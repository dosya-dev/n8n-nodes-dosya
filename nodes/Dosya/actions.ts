import { createHash } from 'crypto';
import type { IBinaryData, IDataObject, IExecuteFunctions, INodeExecutionData } from 'n8n-workflow';
import { NodeApiError, NodeOperationError, sleep } from 'n8n-workflow';

import {
	dosyaRequest,
	getHeader,
	IDEMPOTENCY_HEADER,
	ONE_SHOT_MAX_BYTES,
	parseRetryAfter,
	REPLAY_HEADER,
	USER_AGENT,
} from './transport';

const UPLOAD_TIMEOUT_MS = 10 * 60_000;
/** The page size dosya.dev allows at most for GET /api/files. */
const LIST_PAGE_SIZE = 500;

type BinaryStream = Awaited<ReturnType<IExecuteFunctions['helpers']['getBinaryStream']>>;

/* ------------------------------------------------------------------ helpers */

function rlValue(context: IExecuteFunctions, name: string, itemIndex: number): string {
	const value = context.getNodeParameter(name, itemIndex, '', { extractValue: true }) as string;
	return typeof value === 'string' ? value.trim() : String(value ?? '').trim();
}

/** The folder parameter, where empty (or the "Workspace Root" list entry) means the root. */
export function folderIdOrRoot(value: string): string | null {
	return value === '' || value === 'root' ? null : value;
}

function requireValue(context: IExecuteFunctions, value: string, what: string, itemIndex: number): string {
	if (!value) {
		throw new NodeOperationError(context.getNode(), `No ${what} selected`, {
			description: `Choose a ${what} from the list, or enter its ID.`,
			itemIndex,
		});
	}
	return value;
}

/**
 * The object dosya.dev's answer must carry, refused when it is missing. A
 * success without it would pass on an empty item ("uploaded", but no file id).
 */
function expectObject(
	context: IExecuteFunctions,
	body: IDataObject,
	key: string,
	idKey: string,
	itemIndex: number,
): IDataObject {
	const value = body[key];
	if (value && typeof value === 'object' && !Array.isArray(value)) {
		const id = (value as IDataObject)[idKey];
		if (typeof id === 'string' && id !== '') return value as IDataObject;
	}
	throw new NodeOperationError(context.getNode(), `dosya.dev's answer did not include the ${key}`, {
		description: 'The request may still have worked. Check dosya.dev before running this step again.',
		itemIndex,
	});
}

/** n8n's run index of this node: the same across Retry On Fail attempts, new for each loop pass. */
function runIndexOf(context: IExecuteFunctions, itemIndex: number): number {
	try {
		const n = Number(context.getWorkflowDataProxy(itemIndex).$runIndex);
		return Number.isInteger(n) && n >= 0 ? n : 0;
	} catch {
		return 0;
	}
}

function isoFromUnix(value: unknown): string | null {
	const n = typeof value === 'number' ? value : Number(value);
	if (!Number.isFinite(n) || n <= 0) return null;
	return new Date(n * 1000).toISOString();
}

/**
 * The file name to upload under: the override if given, else the incoming
 * binary's own name. dosya.dev sets a file's type from its extension, so a
 * name without one gets the binary's extension appended rather than being
 * stored as an untyped file.
 */
export function resolveFileName(override: string, binary: Pick<IBinaryData, 'fileName' | 'fileExtension'>): string {
	let name = override.trim() || (binary.fileName ?? '').trim() || 'file';
	const lastDot = name.lastIndexOf('.');
	const hasExtension = lastDot > 0 && lastDot < name.length - 1;
	if (!hasExtension && binary.fileExtension) {
		name = `${name}.${binary.fileExtension.replace(/^\./, '')}`;
	}
	return name;
}

/**
 * A UUID v4 that is the same every time THIS item is uploaded by THIS node
 * in THIS execution, and different otherwise. dosya.dev stores the first
 * completed upload under the key and answers any repeat with it, so a retry
 * after a timeout cannot create a second copy. Content is part of the seed,
 * so two different files in a loop can never share a key.
 */
export function idempotencyKey(parts: {
	executionId: string;
	nodeId: string;
	workspaceId: string;
	folderId: string | null;
	fileName: string;
	sha256: string;
	itemIndex: number;
	/** Without it, upload A, B, A in a loop replayed the first A instead of storing the third. */
	runIndex?: number;
}): string {
	const seed = [
		'n8n-nodes-dosya',
		parts.executionId,
		parts.nodeId,
		parts.workspaceId,
		parts.folderId ?? '',
		parts.fileName,
		parts.sha256,
		String(parts.itemIndex),
		String(parts.runIndex ?? 0),
	].join('\n');
	const h = createHash('sha256').update(seed).digest('hex');
	const variant = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
	return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function fileOutput(file: IDataObject, extra: IDataObject): IDataObject {
	return {
		id: file.id,
		name: file.name,
		size: file.size_bytes,
		mime_type: file.mime_type,
		version: file.version,
		...extra,
	};
}

/* ------------------------------------------------------------------- upload */

export async function uploadFile(this: IExecuteFunctions, i: number): Promise<INodeExecutionData> {
	const workspaceId = requireValue(this, rlValue(this, 'workspace', i), 'workspace', i);
	const folderId = folderIdOrRoot(rlValue(this, 'folder', i));
	const field = (this.getNodeParameter('binaryPropertyName', i) as string).trim();
	const binary = this.helpers.assertBinaryData(i, field);
	const fileName = resolveFileName(this.getNodeParameter('fileName', i, '') as string, binary);

	// Inline (base64) binaries are already in memory; stored ones are read
	// through the binary-data helpers, so nothing here touches the disk.
	let size: number;
	if (binary.id) {
		size = (await this.helpers.getBinaryMetadata(binary.id)).fileSize;
	} else {
		size = Buffer.byteLength(binary.data, 'base64');
	}

	const file =
		size <= ONE_SHOT_MAX_BYTES
			? await uploadOneShot.call(this, i, { workspaceId, folderId, fileName, field })
			: await uploadInParts.call(this, i, { workspaceId, folderId, fileName, field, binary, size });

	return {
		json: fileOutput(file.file, {
			is_new_version: Number(file.file.version) > 1,
			workspace_id: workspaceId,
			folder_id: folderId,
			created_at: isoFromUnix(file.file.created_at),
			hash_verified: file.file.hash_verified === true,
			deduplicated: file.replayed,
			upload_method: file.method,
		}),
		pairedItem: { item: i },
	};
}

async function uploadOneShot(
	this: IExecuteFunctions,
	i: number,
	target: { workspaceId: string; folderId: string | null; fileName: string; field: string },
): Promise<{ file: IDataObject; replayed: boolean; method: string }> {
	const data = await this.helpers.getBinaryDataBuffer(i, target.field);
	if (data.length > ONE_SHOT_MAX_BYTES) {
		throw new NodeOperationError(this.getNode(), 'The file grew while it was being read', { itemIndex: i });
	}
	const sha256 = createHash('sha256').update(data).digest('hex');

	const headers: Record<string, string> = {
		'Content-Length': String(data.length),
		// dosya.dev checks the received bytes against this and refuses a mismatch.
		'X-Dosya-Sha256': sha256,
	};
	const executionId = this.getExecutionId();
	if (executionId) {
		headers[IDEMPOTENCY_HEADER] = idempotencyKey({
			executionId,
			nodeId: this.getNode().id ?? this.getNode().name,
			workspaceId: target.workspaceId,
			folderId: target.folderId,
			fileName: target.fileName,
			sha256,
			itemIndex: i,
			runIndex: runIndexOf(this, i),
		});
	}

	const qs: IDataObject = { workspace_id: target.workspaceId, file_name: target.fileName };
	if (target.folderId) qs.folder_id = target.folderId;

	const response = await dosyaRequest.call(this, {
		method: 'PUT',
		path: '/api/upload/file',
		qs,
		body: data,
		headers,
		idempotent: false,
		timeout: UPLOAD_TIMEOUT_MS,
		itemIndex: i,
	});
	return {
		file: expectObject(this, response.body, 'file', 'id', i),
		replayed: getHeader(response, REPLAY_HEADER) === 'true',
		method: 'single request',
	};
}

/** Read a binary in parts of `partSize` bytes without holding the whole file. */
async function* chunksOf(source: Buffer | BinaryStream, partSize: number): AsyncGenerator<Buffer> {
	if (Buffer.isBuffer(source)) {
		for (let offset = 0; offset < source.length; offset += partSize) {
			yield source.subarray(offset, offset + partSize);
		}
		return;
	}
	let pending: Buffer[] = [];
	let pendingBytes = 0;
	for await (const chunk of source as AsyncIterable<Buffer | string>) {
		let buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		while (buf.length > 0) {
			const take = Math.min(partSize - pendingBytes, buf.length);
			pending.push(buf.subarray(0, take));
			pendingBytes += take;
			buf = buf.subarray(take);
			if (pendingBytes === partSize) {
				yield Buffer.concat(pending, pendingBytes);
				pending = [];
				pendingBytes = 0;
			}
		}
	}
	if (pendingBytes > 0) yield Buffer.concat(pending, pendingBytes);
}

async function uploadInParts(
	this: IExecuteFunctions,
	i: number,
	target: {
		workspaceId: string;
		folderId: string | null;
		fileName: string;
		field: string;
		binary: IBinaryData;
		size: number;
	},
): Promise<{ file: IDataObject; replayed: boolean; method: string }> {
	// Opening a session creates nothing a user can see; an abandoned one is
	// swept by dosya.dev. So it is not retried after an ambiguous failure, but
	// a duplicate session would be harmless if it were.
	const init = await dosyaRequest.call(this, {
		method: 'POST',
		path: '/api/upload/init',
		body: {
			workspace_id: target.workspaceId,
			folder_id: target.folderId,
			file_name: target.fileName,
			file_size: target.size,
			mime_type: target.binary.mimeType,
		},
		idempotent: false,
		itemIndex: i,
	});
	const sessionId = init.body.session_id as string;
	const resumable = init.body.resumable as IDataObject | null;
	if (!sessionId || !resumable) {
		throw new NodeOperationError(this.getNode(), 'dosya.dev did not open a multi-part upload', {
			description: 'Try again. If it keeps happening, contact dosya.dev support.',
			itemIndex: i,
		});
	}
	const partSize = Number(resumable.part_size);
	const source: Buffer | BinaryStream = target.binary.id
		? await this.helpers.getBinaryStream(target.binary.id, partSize)
		: await this.helpers.getBinaryDataBuffer(i, target.field);

	let completed = false;
	// Only a `complete` that failed can have left a finished session behind.
	let reachedComplete = false;
	try {
		let partNumber = 0;
		for await (const part of chunksOf(source, partSize)) {
			partNumber++;
			// Sending a part again replaces the same part, so parts are safe to retry.
			await dosyaRequest.call(this, {
				method: 'PUT',
				path: `/api/upload/${encodeURIComponent(sessionId)}/part/${partNumber}`,
				body: part,
				headers: { 'Content-Length': String(part.length) },
				idempotent: true,
				timeout: UPLOAD_TIMEOUT_MS,
				itemIndex: i,
			});
		}
		// Completing twice is refused (409) rather than duplicated. After an
		// unclear outcome (no answer, a 5xx, or that 409) the session's own
		// status says whether the file was stored, so a lost answer is not
		// reported as a failure and the finished session is never aborted.
		let done: Awaited<ReturnType<typeof dosyaRequest>>;
		reachedComplete = true;
		try {
			done = await dosyaRequest.call(this, {
				method: 'POST',
				path: `/api/upload/${encodeURIComponent(sessionId)}/complete`,
				idempotent: false,
				timeout: UPLOAD_TIMEOUT_MS,
				itemIndex: i,
			});
		} catch (error) {
			const recovered = await completedFile.call(this, i, sessionId, error);
			if (!recovered) {
				// dosyaRequest already turned it into a node error; keep it as it is.
				const nodeError: NodeOperationError | NodeApiError =
					error instanceof NodeOperationError || error instanceof NodeApiError
						? error
						: new NodeOperationError(this.getNode(), error as Error, { itemIndex: i });
				throw nodeError;
			}
			completed = true;
			return { file: recovered, replayed: false, method: 'multi-part' };
		}
		completed = true;
		return { file: expectObject(this, done.body, 'file', 'id', i), replayed: false, method: 'multi-part' };
	} finally {
		if (!completed && !(reachedComplete && (await sessionFinished.call(this, sessionId)))) {
			// Free the session at once instead of leaving it to the sweep. Best effort.
			await dosyaRequest
				.call(this, { method: 'DELETE', path: `/api/upload/${encodeURIComponent(sessionId)}`, idempotent: true })
				.catch(() => undefined);
		}
	}
}

/** Whether a `complete` failure left an outcome dosya.dev may have finished anyway. */
function unclearOutcome(error: unknown): boolean {
	const httpCode = Number((error as { httpCode?: unknown })?.httpCode);
	if (Number.isFinite(httpCode) && httpCode > 0) return httpCode === 409 || httpCode >= 500;
	// No status at all: the connection failed or the answer could not be read.
	return true;
}

async function uploadStatus(this: IExecuteFunctions, sessionId: string): Promise<IDataObject | undefined> {
	try {
		const res = await dosyaRequest.call(this, {
			method: 'GET',
			path: `/api/upload/${encodeURIComponent(sessionId)}/status`,
			idempotent: true,
		});
		return res.body;
	} catch {
		return undefined;
	}
}

async function sessionFinished(this: IExecuteFunctions, sessionId: string): Promise<boolean> {
	const status = await uploadStatus.call(this, sessionId);
	return status?.status === 'complete';
}

/** The stored file, when an unclear `complete` did store it; otherwise undefined. */
async function completedFile(
	this: IExecuteFunctions,
	i: number,
	sessionId: string,
	error: unknown,
): Promise<IDataObject | undefined> {
	if (!unclearOutcome(error)) return undefined;
	const status = await uploadStatus.call(this, sessionId);
	const fileId = status?.status === 'complete' ? status.file_id : undefined;
	if (typeof fileId !== 'string' || fileId === '') return undefined;
	const file = await dosyaRequest.call(this, {
		method: 'GET',
		path: `/api/files/${encodeURIComponent(fileId)}`,
		idempotent: true,
		itemIndex: i,
	});
	const record = expectObject(this, file.body, 'file', 'id', i);
	return { ...record, version: record.version ?? record.current_version };
}

/* ----------------------------------------------------------------- download */

/** A plain https URL with no user:password part: the only shape a signed link has. */
function isSignedLink(url: unknown): url is string {
	if (typeof url !== 'string') return false;
	try {
		const u = new URL(url);
		return u.protocol === 'https:' && u.username === '' && u.password === '';
	} catch {
		return false;
	}
}

/** Answers from the signed link that are worth asking again (with a fresh link). */
const RETRYABLE_DOWNLOAD_STATUS = new Set([429, 500, 502, 503, 504]);
const DOWNLOAD_ATTEMPTS = 3;
const MAX_DOWNLOAD_RETRY_WAIT_SECONDS = 30;

const TRANSIENT_DOWNLOAD_CODES = new Set(['ECONNRESET', 'ECONNABORTED', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN', 'ECONNREFUSED']);

function isTransientDownloadError(error: unknown): boolean {
	const code = (error as { code?: unknown } | undefined)?.code;
	const cause = (error as { cause?: { code?: unknown } } | undefined)?.cause?.code;
	return (
		(typeof code === 'string' && TRANSIENT_DOWNLOAD_CODES.has(code)) ||
		(typeof cause === 'string' && TRANSIENT_DOWNLOAD_CODES.has(cause))
	);
}

export async function downloadFile(this: IExecuteFunctions, i: number): Promise<INodeExecutionData> {
	const fileId = requireValue(this, rlValue(this, 'file', i), 'file', i);
	const outputField = (this.getNodeParameter('binaryPropertyName', i) as string).trim();

	for (let attempt = 1; ; attempt++) {
		// download-url hands back a short-lived signed link as JSON. The bytes
		// are then fetched WITHOUT the credential, so the API key never leaves
		// api.dosya.dev. Each attempt asks for a fresh link, so a retry never
		// runs into one that expired while waiting.
		const grant = await dosyaRequest.call(this, {
			method: 'GET',
			path: `/api/files/${encodeURIComponent(fileId)}/download-url`,
			idempotent: true,
			envelope: false,
			itemIndex: i,
		});
		const url = grant.body.url as string;
		const name = (grant.body.name as string) || fileId;
		if (!isSignedLink(url)) {
			throw new NodeOperationError(this.getNode(), 'dosya.dev returned a download link this node will not open', {
				description: 'The link was not a plain https address. Try again, and contact dosya.dev support if it keeps happening.',
				itemIndex: i,
			});
		}
		const expectedSize = Number(grant.body.size);
		const retry = attempt < DOWNLOAD_ATTEMPTS;

		let response: { statusCode: number; headers: Record<string, unknown>; body: unknown };
		try {
			response = await this.helpers.httpRequest({
				method: 'GET',
				url,
				encoding: 'stream',
				returnFullResponse: true,
				ignoreHttpStatusErrors: true,
				// The signed link answers with the bytes, never a redirect. Following
				// one would let whoever answers it point this n8n server at any
				// address (an internal service, a cloud metadata endpoint) and hand
				// the reply on as the file, so a 3xx is refused below like an error.
				disableFollowRedirect: true,
				headers: { 'User-Agent': USER_AGENT },
				timeout: UPLOAD_TIMEOUT_MS,
			});
		} catch (error) {
			if (retry && isTransientDownloadError(error)) {
				await sleep(attempt * 1000);
				continue;
			}
			throw new NodeOperationError(this.getNode(), error as Error, {
				message: 'Could not download the file from dosya.dev',
				description: 'Check the network connection of your n8n instance, then try again.',
				itemIndex: i,
			});
		}
		if (response.statusCode >= 300) {
			if (retry && RETRYABLE_DOWNLOAD_STATUS.has(response.statusCode)) {
				const wait = parseRetryAfter(getHeader(response, 'retry-after')) ?? attempt;
				if (wait <= MAX_DOWNLOAD_RETRY_WAIT_SECONDS) {
					await drain(response.body);
					await sleep(wait * 1000);
					continue;
				}
			}
			throw new NodeOperationError(
				this.getNode(),
				`The download link from dosya.dev answered with status ${response.statusCode}`,
				{ description: 'The link may have expired before the download started. Try again.', itemIndex: i },
			);
		}

		// The signed link usually answers application/octet-stream whatever the
		// file is (seen live), so a generic type is not passed on: n8n then
		// derives the type from the file name, the same way dosya.dev does.
		const headerType = (getHeader(response, 'content-type') ?? '').split(';')[0].trim().toLowerCase();
		const mimeType = headerType && headerType !== 'application/octet-stream' ? headerType : undefined;
		const binary = await this.helpers.prepareBinaryData(response.body as BinaryStream, name, mimeType);

		// A body that ended cleanly but short is still half a file. Compare what
		// was stored with the size dosya.dev holds before anything downstream
		// trusts it (and, say, deletes the local original).
		const storedSize = binary.id
			? (await this.helpers.getBinaryMetadata(binary.id)).fileSize
			: Buffer.byteLength(binary.data ?? '', 'base64');
		if (Number.isFinite(expectedSize) && expectedSize >= 0 && storedSize !== expectedSize) {
			throw new NodeOperationError(this.getNode(), 'The download from dosya.dev was incomplete', {
				description: `Expected ${expectedSize} bytes but received ${storedSize}. Try again.`,
				itemIndex: i,
			});
		}

		return {
			json: { id: fileId, name, size: Number.isFinite(expectedSize) ? expectedSize : storedSize, mime_type: binary.mimeType ?? mimeType ?? null },
			binary: { [outputField]: binary },
			pairedItem: { item: i },
		};
	}
}

/** Read and discard a body that will not be used, so its connection is freed. */
async function drain(body: unknown): Promise<void> {
	if (!body || typeof (body as AsyncIterable<unknown>)[Symbol.asyncIterator] !== 'function') return;
	try {
		const reader = (body as AsyncIterable<unknown>)[Symbol.asyncIterator]();
		while (!(await reader.next()).done) {
			// discard
		}
	} catch {
		// nothing to do: the body is being thrown away
	}
}

/* --------------------------------------------------------------------- list */

export async function listFiles(this: IExecuteFunctions, i: number): Promise<INodeExecutionData[]> {
	const workspaceId = requireValue(this, rlValue(this, 'workspace', i), 'workspace', i);
	const folderId = folderIdOrRoot(rlValue(this, 'folder', i));
	const returnAll = this.getNodeParameter('returnAll', i) as boolean;
	const limit = returnAll ? Infinity : (this.getNodeParameter('limit', i) as number);
	const options = this.getNodeParameter('options', i, {}) as IDataObject;
	const includeFolders = options.includeFolders === true;
	const sort = (options.sort as string) || 'newest';

	const results: INodeExecutionData[] = [];
	const push = (json: IDataObject) => results.push({ json, pairedItem: { item: i } });
	// Offset pages shift when files arrive while paging, so the last file of
	// one page can come back on the next. Each id is returned once.
	const seen = new Set<string>();
	const firstSighting = (type: string, id: unknown) => {
		const key = `${type}:${String(id)}`;
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	};
	// By name, dosya.dev pages by position instead of offset (keyset), which
	// files arriving or leaving cannot shift. Other orders only have offsets.
	let useCursor = sort === 'name';
	let cursor = '';
	// A cursor the server already handed out, or a page with no file not seen
	// before, means paging is not moving forward. Offset paging ends at
	// total_pages, but keyset paging has no such bound and would loop forever.
	const seenCursors = new Set<string>();
	const stalled = () =>
		new NodeOperationError(this.getNode(), 'dosya.dev kept answering with the same page', {
			description: 'The listing stopped moving forward, so it was ended instead of repeating forever. Try again in a few minutes.',
			itemIndex: i,
		});

	for (let page = 1; results.length < limit; page++) {
		const qs: IDataObject = {
			workspace_id: workspaceId,
			sort,
			per_page: Math.min(LIST_PAGE_SIZE, Math.max(10, limit === Infinity ? LIST_PAGE_SIZE : limit)),
		};
		if (useCursor) {
			qs.dir = 'asc';
			qs.cursor = cursor;
		} else {
			qs.page = page;
		}
		if (folderId) qs.folder_id = folderId;
		const response = await dosyaRequest.call(this, {
			method: 'GET',
			path: '/api/files',
			qs,
			idempotent: true,
			itemIndex: i,
		});
		const body = response.body;
		if (!Array.isArray(body.files)) {
			throw new NodeOperationError(this.getNode(), "dosya.dev's answer did not include the file list", {
				description: 'Try again in a few minutes.',
				itemIndex: i,
			});
		}

		// Subfolders are not paginated: every page repeats the full list, so
		// they are taken from the first page only.
		if (page === 1 && includeFolders) {
			for (const folder of (body.folders as IDataObject[]) ?? []) {
				if (results.length >= limit) break;
				if (!firstSighting('folder', folder.id)) continue;
				push({
					type: 'folder',
					id: folder.id,
					name: folder.name,
					size: folder.total_size_bytes,
					file_count: folder.file_count,
					workspace_id: workspaceId,
					folder_id: folderId,
					created_at: isoFromUnix(folder.created_at),
					updated_at: isoFromUnix(folder.updated_at),
				});
			}
		}

		const files = (body.files as IDataObject[]) ?? [];
		let newFiles = 0;
		for (const file of files) {
			if (results.length >= limit) break;
			if (!firstSighting('file', file.id)) continue;
			newFiles++;
			push({
				type: 'file',
				id: file.id,
				name: file.name,
				size: file.size_bytes,
				mime_type: file.mime_type,
				extension: file.extension,
				version: file.current_version,
				workspace_id: workspaceId,
				folder_id: folderId,
				created_at: isoFromUnix(file.created_at),
				updated_at: isoFromUnix(file.updated_at),
			});
		}

		const pagination = (body.pagination as IDataObject) ?? {};
		if (files.length === 0) break;
		if (useCursor && typeof pagination.next_cursor !== 'undefined') {
			if (typeof pagination.next_cursor !== 'string' || pagination.next_cursor === '') break;
			if (results.length >= limit) break;
			if (newFiles === 0 || seenCursors.has(pagination.next_cursor)) throw stalled();
			seenCursors.add(pagination.next_cursor);
			cursor = pagination.next_cursor;
			continue;
		}
		// A server without keyset paging ignores the cursor and answered page 1:
		// carry on with offsets from page 2.
		useCursor = false;
		const totalPages = Number(pagination.total_pages ?? 1);
		if (page >= totalPages) break;
	}
	return results;
}

/* ------------------------------------------------------------ create folder */

/**
 * dosya.dev treats "/" and "\" in a folder name as nesting, so "Clients/Acme"
 * creates Acme inside Clients. With `replaceSlashes` they become dashes and
 * the name stays one folder, which is what a customer name like "A/B Ltd" needs.
 */
export function folderNameFor(name: string, replaceSlashes: boolean): string {
	const trimmed = name.trim();
	return replaceSlashes ? trimmed.replace(/[\\/]+/g, '-') : trimmed;
}

export async function createFolder(this: IExecuteFunctions, i: number): Promise<INodeExecutionData> {
	const workspaceId = requireValue(this, rlValue(this, 'workspace', i), 'workspace', i);
	const parentId = folderIdOrRoot(rlValue(this, 'folder', i));
	const options = this.getNodeParameter('options', i, {}) as IDataObject;
	const name = folderNameFor(this.getNodeParameter('name', i) as string, options.slashesInName === true);
	if (name.split(/[\\/]/).every((segment) => segment.trim() === '')) {
		throw new NodeOperationError(this.getNode(), 'The folder name is empty', {
			description: 'Enter a name, or check that the expression for it returns text.',
			itemIndex: i,
		});
	}

	const body: IDataObject = { workspace_id: workspaceId, name };
	if (parentId) body.parent_id = parentId;

	// dosya.dev reuses a folder that already exists under that name instead
	// of creating a second one, so this is safe to retry.
	const response = await dosyaRequest.call(this, {
		method: 'POST',
		path: '/api/folders',
		body,
		idempotent: true,
		itemIndex: i,
	});
	const folder = expectObject(this, response.body, 'folder', 'id', i);
	const createdCount = Number(response.body.created_count ?? 0);
	return {
		json: {
			id: folder.id,
			name: folder.name,
			parent_id: folder.parent_id ?? null,
			workspace_id: workspaceId,
			created: createdCount > 0,
			created_count: createdCount,
		},
		pairedItem: { item: i },
	};
}

/* -------------------------------------------------------- create share link */

function optionError(context: IExecuteFunctions, message: string, description: string, itemIndex: number) {
	return new NodeOperationError(context.getNode(), message, { description, itemIndex });
}

/**
 * The share options as dosya.dev expects them. n8n does not convert an
 * expression's result to the field's declared type, so a number can arrive in
 * Access Code and text in Expires In Days or View Only. Each is converted when
 * the meaning is clear and refused otherwise: a protection that was asked for
 * is never silently left out of the link.
 */
export function shareOptionsBody(
	context: IExecuteFunctions,
	options: IDataObject,
	itemIndex: number,
): { body: IDataObject; wantsPassword: boolean; wantsExpiry: boolean; wantsViewOnly: boolean } {
	const body: IDataObject = {};

	// An option the user added to the node is a protection they asked for. An
	// expression that comes back empty (a renamed column, an empty cell, a
	// missing field) must not quietly turn into "no protection": it is refused
	// here, and a link without that protection needs the option removed.
	const blank = (v: unknown) => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
	const emptyOption = (key: string, label: string, fix: string) => {
		if (Object.prototype.hasOwnProperty.call(options, key) && blank(options[key])) {
			throw optionError(
				context,
				`${label} is empty`,
				`${fix} If it comes from an expression, check that the field exists and has a value. To create the link without it, remove ${label} from the options.`,
				itemIndex,
			);
		}
	};
	emptyOption('accessCode', 'Access Code', 'Enter an access code of at least 8 characters.');
	emptyOption('expiresInDays', 'Expires In Days', 'Enter a number of days, or 0 for the workspace default.');
	emptyOption('viewOnly', 'View Only', 'Set it to true or false.');

	const rawDays = options.expiresInDays;
	if (rawDays !== undefined && rawDays !== null && rawDays !== '') {
		const days =
			typeof rawDays === 'number'
				? rawDays
				: typeof rawDays === 'string' && /^\s*\d+(\.\d+)?\s*$/.test(rawDays)
					? Number(rawDays)
					: NaN;
		if (!Number.isFinite(days) || days < 0) {
			throw optionError(
				context,
				`Expires In Days must be a number of days, not ${JSON.stringify(rawDays)}`,
				'Enter 0 for the workspace default, or a positive number of days. If it comes from an expression, make it return a number such as 7.',
				itemIndex,
			);
		}
		if (days > 0) body.expires_in_days = days;
	}

	const rawCode = options.accessCode;
	if (rawCode !== undefined && rawCode !== null && rawCode !== '') {
		let code: string;
		if (typeof rawCode === 'string') code = rawCode;
		else if ((typeof rawCode === 'number' && Number.isFinite(rawCode)) || typeof rawCode === 'bigint') code = String(rawCode);
		else {
			throw optionError(
				context,
				'The access code must be text',
				'If it comes from an expression, make it return text or a number.',
				itemIndex,
			);
		}
		if (code.trim().length < 8) {
			throw optionError(
				context,
				'The access code is shorter than 8 characters',
				'dosya.dev needs an access code of at least 8 characters.',
				itemIndex,
			);
		}
		// The API calls it `password`. It is what a recipient types to open
		// the link, not a dosya.dev account password.
		body.password = code;
	}

	const rawViewOnly = options.viewOnly;
	let viewOnly = false;
	if (rawViewOnly === true || rawViewOnly === 1) viewOnly = true;
	else if (typeof rawViewOnly === 'string' && rawViewOnly.trim() !== '') {
		const v = rawViewOnly.trim().toLowerCase();
		if (v === 'true') viewOnly = true;
		else if (v !== 'false') {
			throw optionError(
				context,
				`View Only must be true or false, not ${JSON.stringify(rawViewOnly)}`,
				'If it comes from an expression, make it return true or false.',
				itemIndex,
			);
		}
	} else if (rawViewOnly !== undefined && rawViewOnly !== null && rawViewOnly !== false && rawViewOnly !== 0 && rawViewOnly !== '') {
		throw optionError(
			context,
			'View Only must be true or false',
			'If it comes from an expression, make it return true or false.',
			itemIndex,
		);
	}
	if (viewOnly) body.lock_mode = 'view_only';

	return {
		body,
		wantsPassword: body.password !== undefined,
		wantsExpiry: body.expires_in_days !== undefined,
		wantsViewOnly: viewOnly,
	};
}

export async function createShareLink(this: IExecuteFunctions, i: number): Promise<INodeExecutionData> {
	const target = this.getNodeParameter('shareTarget', i) as 'file' | 'folder';
	const targetId =
		target === 'folder'
			? requireValue(this, folderIdOrRoot(rlValue(this, 'shareFolder', i)) ?? '', 'folder', i)
			: requireValue(this, rlValue(this, 'file', i), 'file', i);
	const options = this.getNodeParameter('options', i, {}) as IDataObject;
	const { body, wantsPassword, wantsExpiry, wantsViewOnly } = shareOptionsBody(this, options, i);

	const path =
		target === 'folder'
			? `/api/folders/${encodeURIComponent(targetId)}/share`
			: `/api/files/${encodeURIComponent(targetId)}/share`;

	// Every successful call creates a new link, so this is never retried
	// after an ambiguous failure. A 429 is still retried: dosya.dev refuses a
	// rate-limited request before creating anything.
	const response = await dosyaRequest.call(this, {
		method: 'POST',
		path,
		body,
		idempotent: false,
		itemIndex: i,
	});
	const link = expectObject(this, response.body, 'link', 'id', i);
	const linkId = String(link.id);
	// Revoke a link this step created but cannot hand on as asked. The error
	// names the link by its id, never its address: with Continue On Fail the
	// error travels on in the item, and an address in it would be an open,
	// unprotected link in whatever logs or messages come next.
	const refuse = async (message: string) => {
		const revoked = await dosyaRequest
			.call(this, { method: 'POST', path: `/api/shares/${encodeURIComponent(linkId)}/revoke`, idempotent: true, itemIndex: i })
			.then(() => true, () => false);
		throw new NodeOperationError(this.getNode(), message, {
			description: revoked
				? 'The link was revoked straight away, so nobody can open it. Try again, and contact dosya.dev support if it keeps happening.'
				: `The link could not be revoked automatically. Revoke the share link with id ${linkId} in dosya.dev now.`,
			itemIndex: i,
		});
	};
	if (typeof link.url !== 'string' || link.url === '') {
		await refuse("dosya.dev's answer did not include the link's address");
	}

	// Confirm the link carries what was asked for before handing it on. A
	// protection the answer does not confirm counts as missing: reporting it
	// as present without having checked it is exactly the silent gap this
	// step exists to prevent.
	const missing: string[] = [];
	if (wantsPassword && link.is_password_protected !== true && link.is_password_protected !== 1) {
		missing.push(link.is_password_protected === undefined ? 'confirmed access code' : 'access code');
	}
	if (wantsExpiry) {
		const expiresAt = typeof link.expires_at === 'number' ? link.expires_at : Number(link.expires_at);
		const createdAt = typeof link.created_at === 'number' && link.created_at > 0 ? link.created_at : Math.floor(Date.now() / 1000);
		// A day of slack covers rounding to whole days and clock skew. An
		// earlier expiry than asked is stricter, so only a later one is refused.
		const latest = createdAt + (body.expires_in_days as number) * 86_400 + 86_400;
		if (link.expires_at === null || link.expires_at === undefined || !Number.isFinite(expiresAt) || expiresAt <= 0) missing.push('expiry');
		else if (expiresAt > latest) missing.push('requested expiry (it expires later than asked)');
	}
	if (wantsViewOnly && link.lock_mode !== 'view_only') missing.push('view-only');
	if (missing.length > 0) await refuse(`dosya.dev created the link without its ${missing.join(', ')}`);

	return {
		json: {
			id: link.id,
			url: link.url,
			target_type: target,
			target_id: targetId,
			expires_at: isoFromUnix(link.expires_at),
			view_only: link.lock_mode === 'view_only',
			access_code_required: link.is_password_protected === true || link.is_password_protected === 1,
			access_mode: link.access_mode,
			created_at: isoFromUnix(link.created_at),
		},
		pairedItem: { item: i },
	};
}

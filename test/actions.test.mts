import { createHash } from 'crypto';
import type { INodeExecutionData } from 'n8n-workflow';
import { describe, expect, it, vi } from 'vitest';

vi.mock('n8n-workflow', async (importOriginal) => ({
	...(await importOriginal<typeof import('n8n-workflow')>()),
	sleep: vi.fn(async () => undefined),
}));

import {
	createFolder,
	createShareLink,
	downloadFile,
	folderNameFor,
	idempotencyKey,
	listFiles,
	resolveFileName,
	uploadFile,
} from '../nodes/Dosya/actions';
import { Dosya, errorOutput, routedErrorOutput } from '../nodes/Dosya/Dosya.node';
import { collect, fakeContext, streamOf } from './fake-context';

const MB = 1024 * 1024;
const UNICODE_NAME = 'Rapor ğüşİ é + & #1 (final) 東京 %20.pdf';

function bytes(n: number, seed = 1): Buffer {
	const b = Buffer.alloc(n);
	let x = seed;
	for (let i = 0; i < n; i++) {
		x = (x * 1103515245 + 12345) & 0x7fffffff;
		b[i] = x & 0xff;
	}
	return b;
}

const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');

function inlineBinary(data: Buffer, fileName = UNICODE_NAME, mimeType = 'application/pdf') {
	return { data: data.toString('base64'), fileName, mimeType, fileExtension: 'pdf' };
}

const uploadParams = (extra = {}) => ({
	workspace: 'ws_test',
	folder: '',
	binaryPropertyName: 'data',
	fileName: '',
	...extra,
});

const created = (file: object) => ({ status: 201, body: { ok: true, file } });

describe('Upload', () => {
	it('sends a small file in one request, byte for byte, with its name untouched', async () => {
		const data = bytes(150_000);
		const { context, calls } = fakeContext({
			params: uploadParams({ folder: 'fld_target' }),
			binary: { data: inlineBinary(data) },
			api: [created({ id: 'file_1', name: UNICODE_NAME, size_bytes: data.length, mime_type: 'application/pdf', version: 1, created_at: 1791000000, hash_verified: true })],
		});
		const out = await uploadFile.call(context, 0);

		expect(calls).toHaveLength(1);
		const [put] = calls;
		expect(put.method).toBe('PUT');
		expect(put.url).toBe('https://api.dosya.dev/api/upload/file');
		// Names travel as query values and are encoded by the HTTP client, not by us.
		expect(put.qs).toEqual({ workspace_id: 'ws_test', file_name: UNICODE_NAME, folder_id: 'fld_target' });
		expect(Buffer.compare(put.body as Buffer, data)).toBe(0);
		expect(put.headers['Content-Length']).toBe(String(data.length));
		expect(put.headers['X-Dosya-Sha256']).toBe(sha256(data));
		expect(put.headers['X-Dosya-Idempotency-Key']).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

		expect(out.json).toMatchObject({
			id: 'file_1',
			name: UNICODE_NAME,
			size: data.length,
			version: 1,
			is_new_version: false,
			workspace_id: 'ws_test',
			folder_id: 'fld_target',
			hash_verified: true,
			deduplicated: false,
			created_at: '2026-10-03T04:00:00.000Z',
		});
		expect(out.pairedItem).toEqual({ item: 0 });
	});

	it('uploads to the workspace root when no folder or "Workspace Root" is chosen', async () => {
		for (const folder of ['', 'root']) {
			const { context, calls } = fakeContext({
				params: uploadParams({ folder }),
				binary: { data: inlineBinary(bytes(10)) },
				api: [created({ id: 'file_1', version: 1 })],
			});
			const out = await uploadFile.call(context, 0);
			expect(calls[0].qs).not.toHaveProperty('folder_id');
			expect(out.json.folder_id).toBeNull();
		}
	});

	it('sends the same idempotency key when the same item is retried, so no duplicate is created', async () => {
		const data = bytes(1000);
		const keyOf = async (executionId: string) => {
			const { context, calls } = fakeContext({
				params: uploadParams(),
				binary: { data: inlineBinary(data) },
				executionId,
				api: [created({ id: 'file_1', version: 1 })],
			});
			await uploadFile.call(context, 0);
			return calls[0].headers['X-Dosya-Idempotency-Key'];
		};
		expect(await keyOf('exec-9')).toBe(await keyOf('exec-9'));
		expect(await keyOf('exec-9')).not.toBe(await keyOf('exec-10'));
	});

	it('gives different files in the same run different keys', () => {
		const base = { executionId: 'e', nodeId: 'n', workspaceId: 'w', folderId: null, fileName: 'a.pdf', sha256: 'x', itemIndex: 0 };
		const key = idempotencyKey(base);
		expect(idempotencyKey({ ...base, sha256: 'y' })).not.toBe(key);
		expect(idempotencyKey({ ...base, itemIndex: 1 })).not.toBe(key);
		expect(idempotencyKey({ ...base, fileName: 'b.pdf' })).not.toBe(key);
		expect(idempotencyKey({ ...base, folderId: 'fld_1' })).not.toBe(key);
	});

	it('reports a replayed upload as deduplicated', async () => {
		const { context } = fakeContext({
			params: uploadParams(),
			binary: { data: inlineBinary(bytes(10)) },
			api: [{ status: 200, body: { ok: true, file: { id: 'file_1', version: 1 } }, headers: { 'X-Dosya-Idempotent-Replay': 'true' } }],
		});
		const out = await uploadFile.call(context, 0);
		expect(out.json.deduplicated).toBe(true);
	});

	it('reports a same-name upload as a new version', async () => {
		const { context } = fakeContext({
			params: uploadParams(),
			binary: { data: inlineBinary(bytes(10)) },
			api: [created({ id: 'file_1', version: 3 })],
		});
		const out = await uploadFile.call(context, 0);
		expect(out.json).toMatchObject({ version: 3, is_new_version: true });
	});

	it('uses the File Name override', async () => {
		const { context, calls } = fakeContext({
			params: uploadParams({ fileName: 'Invoice 2026/10.pdf' }),
			binary: { data: inlineBinary(bytes(10)) },
			api: [created({ id: 'file_1', version: 1 })],
		});
		await uploadFile.call(context, 0);
		expect(calls[0].qs?.file_name).toBe('Invoice 2026/10.pdf');
	});

	it('streams a large stored binary in parts and reassembles to the same bytes', async () => {
		const size = 55 * MB + 12345;
		const data = bytes(size, 7);
		const partSize = 10 * MB;
		const parts = Math.ceil(size / partSize);
		const { context, calls, helpers } = fakeContext({
			params: uploadParams({ folder: 'fld_big' }),
			binary: { data: { data: '', id: 'filesystem-v2:big', fileName: 'backup.tar', mimeType: 'application/x-tar', fileExtension: 'tar' } },
			stored: { 'filesystem-v2:big': data },
			api: [
				{ status: 201, body: { ok: true, session_id: 'upl_1', resumable: { part_size: partSize, total_parts: parts } } },
				...Array.from({ length: parts }, (_, n) => ({ status: 201, body: { ok: true, part_number: n + 1 } })),
				{ status: 200, body: { ok: true, file: { id: 'file_big', name: 'backup.tar', size_bytes: size, version: 1 } } },
			],
		});
		const getBuffer = vi.spyOn(helpers, 'getBinaryDataBuffer');
		const out = await uploadFile.call(context, 0);

		expect(getBuffer).not.toHaveBeenCalled(); // never held whole in memory
		const [init, ...rest] = calls;
		expect(init.url).toBe('https://api.dosya.dev/api/upload/init');
		expect(init.body).toMatchObject({ workspace_id: 'ws_test', folder_id: 'fld_big', file_name: 'backup.tar', file_size: size });
		const partCalls = rest.slice(0, parts);
		expect(partCalls.map((c) => c.url)).toEqual(
			Array.from({ length: parts }, (_, n) => `https://api.dosya.dev/api/upload/upl_1/part/${n + 1}`),
		);
		for (const c of partCalls.slice(0, -1)) expect((c.body as Buffer).length).toBe(partSize);
		expect(Buffer.compare(Buffer.concat(partCalls.map((c) => c.body as Buffer)), data)).toBe(0);
		expect(rest[parts].url).toBe('https://api.dosya.dev/api/upload/upl_1/complete');
		expect(out.json).toMatchObject({ id: 'file_big', size, upload_method: 'multi-part' });
	});

	it('retries a failed part and abandons the session if the upload cannot finish', async () => {
		const size = 51 * MB;
		const data = bytes(size, 3);
		const { context, calls } = fakeContext({
			params: uploadParams(),
			binary: { data: inlineBinary(data, 'big.bin', 'application/octet-stream') },
			api: [
				{ status: 201, body: { ok: true, session_id: 'upl_2', resumable: { part_size: 10 * MB, total_parts: 6 } } },
				{ status: 503, body: { ok: false, error: 'busy' } },
				{ status: 201, body: { ok: true } }, // part 1 on retry
				{ status: 400, body: { ok: false, error: 'Storage limit reached', upgrade: { plan_id: 'starter' } } }, // part 2
				{ status: 200, body: { ok: true } }, // DELETE session
			],
		});
		await expect(uploadFile.call(context, 0)).rejects.toMatchObject({ message: 'Storage limit reached' });
		expect(calls.map((c) => `${c.method} ${c.url.replace('https://api.dosya.dev', '')}`)).toEqual([
			'POST /api/upload/init',
			'PUT /api/upload/upl_2/part/1',
			'PUT /api/upload/upl_2/part/1',
			'PUT /api/upload/upl_2/part/2',
			'DELETE /api/upload/upl_2',
		]);
	});

	it('names a missing binary field clearly', async () => {
		const { context } = fakeContext({ params: uploadParams({ binaryPropertyName: 'attachment_0' }), binary: {} });
		await expect(uploadFile.call(context, 0)).rejects.toThrow('attachment_0');
	});
});

describe('Upload: findings from the 2026-12 n8n report', () => {
	it('POT-001: the same file uploaded again in a later loop pass gets a new idempotency key', async () => {
		const data = bytes(1000, 9);
		const keyFor = async (runIndex: number) => {
			const { context, calls } = fakeContext({
				params: uploadParams(),
				binary: { data: inlineBinary(data) },
				runIndex,
				api: [created({ id: 'file_1', name: 'a.pdf', version: 1 })],
			});
			await uploadFile.call(context, 0);
			return calls[0].headers['X-Dosya-Idempotency-Key'];
		};
		expect(await keyFor(0)).toBe(await keyFor(0));
		expect(await keyFor(0)).not.toBe(await keyFor(2));
	});

	it('BUG-001: a 200 without a file is not reported as an upload', async () => {
		const { context } = fakeContext({
			params: uploadParams(),
			binary: { data: inlineBinary(bytes(100)) },
			api: [{ status: 200, body: { ok: true } }],
		});
		await expect(uploadFile.call(context, 0)).rejects.toThrow(/did not include the file/);
	});

	const big = () => {
		const size = 51 * MB;
		return { size, binary: { data: inlineBinary(bytes(size, 4), 'big.bin', 'application/octet-stream') } };
	};
	const init = { status: 201, body: { ok: true, session_id: 'upl_9', resumable: { part_size: 26 * MB, total_parts: 2 } } };
	const partOk = { status: 201, body: { ok: true } };

	it('BUG-003: a lost answer to complete is recovered from the session status, not aborted', async () => {
		const { binary } = big();
		const { context, calls } = fakeContext({
			params: uploadParams(),
			binary,
			api: [
				init,
				partOk,
				partOk,
				{ throw: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) },
				{ status: 200, body: { ok: true, status: 'complete', file_id: 'file_big' } },
				{ status: 200, body: { ok: true, file: { id: 'file_big', name: 'big.bin', size_bytes: 51 * MB, current_version: 1 } } },
			],
		});
		const out = await uploadFile.call(context, 0);
		expect(out.json).toMatchObject({ id: 'file_big', version: 1, is_new_version: false, upload_method: 'multi-part' });
		const lines = calls.map((c) => `${c.method} ${c.url.replace('https://api.dosya.dev', '')}`);
		expect(lines).toContain('GET /api/upload/upl_9/status');
		expect(lines).not.toContain('DELETE /api/upload/upl_9');
	});

	it('BUG-003: an unfinished session after a failed complete is still aborted', async () => {
		const { binary } = big();
		const { context, calls } = fakeContext({
			params: uploadParams(),
			binary,
			api: [
				init,
				partOk,
				partOk,
				{ status: 503, body: { ok: false, error: 'busy' } },
				{ status: 200, body: { ok: true, status: 'uploading', file_id: null } },
				{ status: 200, body: { ok: true, status: 'uploading', file_id: null } },
				{ status: 200, body: { ok: true } },
			],
		});
		await expect(uploadFile.call(context, 0)).rejects.toThrow();
		expect(calls.at(-1)).toMatchObject({ method: 'DELETE', url: 'https://api.dosya.dev/api/upload/upl_9' });
	});
});

describe('resolveFileName', () => {
	it('keeps the incoming name and adds a missing extension', () => {
		expect(resolveFileName('', { fileName: UNICODE_NAME, fileExtension: 'pdf' })).toBe(UNICODE_NAME);
		expect(resolveFileName('', { fileName: 'report', fileExtension: 'pdf' })).toBe('report.pdf');
		expect(resolveFileName('  Q3 summary  ', { fileName: 'x.pdf', fileExtension: 'pdf' })).toBe('Q3 summary.pdf');
		expect(resolveFileName('', { fileExtension: 'png' })).toBe('file.png');
		expect(resolveFileName('', { fileName: '.env' })).toBe('.env');
	});
});

describe('Download', () => {
	it('fetches the bytes from the signed link without the API key and keeps name and type', async () => {
		const data = bytes(300_000, 5);
		const { context, calls, prepared } = fakeContext({
			params: { file: 'file_1', binaryPropertyName: 'data' },
			api: [{ status: 200, body: { url: 'https://storage.example/signed?sig=abc', size: data.length, name: UNICODE_NAME, region: 'eu' } }],
			download: { status: 200, headers: { 'content-type': 'application/pdf; charset=binary' }, stream: streamOf(data, 4096) },
		});
		const out = await downloadFile.call(context, 0);

		expect(calls[0]).toMatchObject({ url: 'https://api.dosya.dev/api/files/file_1/download-url', authenticated: true });
		expect(calls[1]).toMatchObject({ url: 'https://storage.example/signed?sig=abc', authenticated: false });
		expect(calls[1].headers.Authorization).toBeUndefined();
		expect(Buffer.compare(prepared[0].data, data)).toBe(0);
		expect(prepared[0]).toMatchObject({ fileName: UNICODE_NAME, mimeType: 'application/pdf' });
		expect(out.json).toEqual({ id: 'file_1', name: UNICODE_NAME, size: data.length, mime_type: 'application/pdf' });
		expect(Object.keys(out.binary!)).toEqual(['data']);
	});

	it('lets n8n pick the type from the name when the link only says octet-stream', async () => {
		const { context, prepared } = fakeContext({
			params: { file: 'file_1', binaryPropertyName: 'data' },
			api: [{ status: 200, body: { url: 'https://storage.example/x', size: 3, name: 'scan.pdf' } }],
			download: { status: 200, headers: { 'Content-Type': 'application/octet-stream' }, stream: streamOf(Buffer.from('pdf'), 2) },
		});
		await downloadFile.call(context, 0);
		expect(prepared[0].mimeType).toBeUndefined();
		expect(prepared[0].fileName).toBe('scan.pdf');
	});

	it('never follows a redirect from the signed link, and refuses one', async () => {
		const { context, prepared } = fakeContext({
			params: { file: 'file_1', binaryPropertyName: 'data' },
			api: [{ status: 200, body: { url: 'https://storage.example/x', size: 3, name: 'a.txt' } }],
			download: { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' }, stream: streamOf(Buffer.from(''), 1) },
		});
		await expect(downloadFile.call(context, 0)).rejects.toThrow(/answered with status 302/);
		const request = (context.helpers.httpRequest as unknown as { mock: { calls: unknown[][] } }).mock.calls[0][0] as Record<string, unknown>;
		expect(request.disableFollowRedirect).toBe(true);
		expect(prepared).toHaveLength(0);
	});

	it('refuses a signed link that is not https before fetching it', async () => {
		for (const url of ['http://storage.example/x', 'file:///etc/passwd', 'https://user:pw@storage.example/x', 'not a url']) {
			const { context, calls } = fakeContext({
				params: { file: 'file_1', binaryPropertyName: 'data' },
				api: [{ status: 200, body: { url, size: 3, name: 'a.txt' } }],
				download: { status: 200, stream: streamOf(Buffer.from('abc'), 1) },
			});
			await expect(downloadFile.call(context, 0)).rejects.toThrow(/download link/);
			expect(calls).toHaveLength(1);
		}
	});

	it('BUG-002: a body that ends early is refused, not passed on as the file', async () => {
		const { context } = fakeContext({
			params: { file: 'file_1', binaryPropertyName: 'data' },
			api: [{ status: 200, body: { url: 'https://storage.example/x', size: 1048576, name: 'v.mp4' } }],
			download: { status: 200, stream: streamOf(bytes(524288), 65536) },
		});
		await expect(downloadFile.call(context, 0)).rejects.toThrow(/incomplete/);
	});

	it('BUG-004: a 503 from the signed link is retried with a fresh link', async () => {
		const data = Buffer.from('hello');
		const grant = { status: 200, body: { url: 'https://storage.example/x', size: data.length, name: 'a.txt' } };
		const { context, calls, helpers } = fakeContext({
			params: { file: 'file_1', binaryPropertyName: 'data' },
			api: [grant, grant],
		});
		helpers.httpRequest
			.mockResolvedValueOnce({ statusCode: 503, headers: {}, body: streamOf(Buffer.from('busy'), 4) })
			.mockResolvedValueOnce({ statusCode: 200, headers: {}, body: streamOf(data, 2) });
		const out = await downloadFile.call(context, 0);
		expect(out.json).toMatchObject({ size: data.length });
		expect(calls.filter((c) => c.url.endsWith('/download-url'))).toHaveLength(2);
		expect(helpers.httpRequest).toHaveBeenCalledTimes(2);
	});

	it('reports an unavailable file', async () => {
		const { context } = fakeContext({
			params: { file: 'file_gone', binaryPropertyName: 'data' },
			api: [{ status: 404, body: { ok: false, error: 'File not found' } }],
		});
		await expect(downloadFile.call(context, 0)).rejects.toMatchObject({ message: 'File not found' });
	});
});

describe('Get Many', () => {
	const file = (n: number) => ({ id: `file_${n}`, name: `f${n}.txt`, size_bytes: n, mime_type: 'text/plain', extension: '.txt', current_version: 1, created_at: 1791000000, updated_at: 1791000000 });
	const page = (n: number, ids: number[], totalPages: number) => ({
		status: 200,
		body: { ok: true, folders: [{ id: 'fld_a', name: 'A', total_size_bytes: 5, file_count: 2 }], files: ids.map(file), pagination: { page: n, per_page: 500, total_files: 1001, total_pages: totalPages } },
	});

	it('follows every page when Return All is on, listing subfolders once', async () => {
		const { context, calls } = fakeContext({
			params: { workspace: 'ws_test', folder: 'fld_x', returnAll: true, options: { includeFolders: true } },
			api: [page(1, [1, 2], 3), page(2, [3, 4], 3), page(3, [5], 3)],
		});
		const out = await listFiles.call(context, 0);
		expect(calls.map((c) => c.qs?.page)).toEqual([1, 2, 3]);
		expect(calls[0].qs).toMatchObject({ workspace_id: 'ws_test', folder_id: 'fld_x', per_page: 500, sort: 'newest' });
		expect(out.map((i) => i.json.id)).toEqual(['fld_a', 'file_1', 'file_2', 'file_3', 'file_4', 'file_5']);
		expect(out[1].json).toMatchObject({ type: 'file', size: 1, version: 1, folder_id: 'fld_x', workspace_id: 'ws_test' });
		expect(out[0].json.type).toBe('folder');
	});

	it('stops at the limit without fetching further pages', async () => {
		const { context, calls } = fakeContext({
			params: { workspace: 'ws_test', folder: '', returnAll: false, limit: 3, options: {} },
			api: [page(1, [1, 2], 3), page(2, [3, 4], 3)],
		});
		const out = await listFiles.call(context, 0);
		expect(out).toHaveLength(3);
		expect(calls).toHaveLength(2);
		expect(calls[0].qs).not.toHaveProperty('folder_id');
		expect(calls[0].qs?.per_page).toBe(10); // the API's minimum page size
	});

	it('returns nothing for an empty folder', async () => {
		const { context } = fakeContext({
			params: { workspace: 'ws_test', folder: '', returnAll: true, options: {} },
			api: [{ status: 200, body: { ok: true, folders: [], files: [], pagination: { total_pages: 1 } } }],
		});
		expect(await listFiles.call(context, 0)).toEqual([]);
	});
});

describe('Get Many: findings from the 2026-12 n8n report', () => {
	const file = (n: number) => ({ id: `file_${n}`, name: `f${n}.txt`, size_bytes: n });

	it('POT-002: a file that slides onto the next offset page is returned once', async () => {
		const { context } = fakeContext({
			params: { workspace: 'ws_test', folder: '', returnAll: true, options: {} },
			api: [
				{ status: 200, body: { ok: true, files: [file(1), file(2)], pagination: { total_pages: 2 } } },
				{ status: 200, body: { ok: true, files: [file(2), file(3)], pagination: { total_pages: 2 } } },
			],
		});
		const out = await listFiles.call(context, 0);
		expect(out.map((o) => o.json.id)).toEqual(['file_1', 'file_2', 'file_3']);
	});

	it('POT-002: sorted by name it pages by cursor', async () => {
		const { context, calls } = fakeContext({
			params: { workspace: 'ws_test', folder: '', returnAll: true, options: { sort: 'name' } },
			api: [
				{ status: 200, body: { ok: true, files: [file(1)], pagination: { next_cursor: 'c2' } } },
				{ status: 200, body: { ok: true, files: [file(2)], pagination: { next_cursor: null } } },
			],
		});
		const out = await listFiles.call(context, 0);
		expect(out.map((o) => o.json.id)).toEqual(['file_1', 'file_2']);
		expect(calls[0].qs).toMatchObject({ sort: 'name', dir: 'asc', cursor: '' });
		expect(calls[0].qs?.page).toBeUndefined();
		expect(calls[1].qs).toMatchObject({ cursor: 'c2' });
	});

	it('stops with an error when the cursor does not move forward', async () => {
		const same = { status: 200, body: { ok: true, files: [file(1)], pagination: { next_cursor: 'c1' } } };
		const { context, calls } = fakeContext({
			params: { workspace: 'ws_test', folder: '', returnAll: true, options: { sort: 'name' } },
			api: [same, same, same, same],
		});
		await expect(listFiles.call(context, 0)).rejects.toThrow(/same page/);
		expect(calls.length).toBeLessThanOrEqual(2);
	});

	it('stops with an error when a new cursor brings only files already returned', async () => {
		const { context } = fakeContext({
			params: { workspace: 'ws_test', folder: '', returnAll: true, options: { sort: 'name' } },
			api: [
				{ status: 200, body: { ok: true, files: [file(1)], pagination: { next_cursor: 'c2' } } },
				{ status: 200, body: { ok: true, files: [file(1)], pagination: { next_cursor: 'c3' } } },
			],
		});
		await expect(listFiles.call(context, 0)).rejects.toThrow(/same page/);
	});

	it('BUG-001: an answer without a file list is not an empty folder', async () => {
		const { context } = fakeContext({
			params: { workspace: 'ws_test', folder: '', returnAll: true, options: {} },
			api: [{ status: 200, body: { ok: true } }],
		});
		await expect(listFiles.call(context, 0)).rejects.toThrow(/file list/);
	});
});

describe('Create Folder', () => {
	it('reports a reused folder as not created', async () => {
		const { context, calls } = fakeContext({
			params: { workspace: 'ws_test', folder: 'fld_clients', name: 'Acme Ltd', options: {} },
			api: [{ status: 201, body: { ok: true, folder: { id: 'fld_acme', name: 'Acme Ltd', parent_id: 'fld_clients' }, created_count: 0 } }],
		});
		const out = await createFolder.call(context, 0);
		expect(calls[0].body).toEqual({ workspace_id: 'ws_test', name: 'Acme Ltd', parent_id: 'fld_clients' });
		expect(out.json).toMatchObject({ id: 'fld_acme', created: false, parent_id: 'fld_clients' });
	});

	it('can keep a customer name with slashes as one folder', () => {
		expect(folderNameFor(' A/B Trading\\Ltd ', true)).toBe('A-B Trading-Ltd');
		expect(folderNameFor('Clients/Acme', false)).toBe('Clients/Acme');
	});

	it('refuses an empty name before calling the API', async () => {
		for (const name of ['', '   ', '/', ' / \\ ']) {
			const { context, calls } = fakeContext({ params: { workspace: 'ws_test', folder: '', name, options: {} } });
			await expect(createFolder.call(context, 0)).rejects.toThrow('The folder name is empty');
			expect(calls).toHaveLength(0);
		}
	});
});

describe('Create Share Link', () => {
	const link = { status: 201, body: { ok: true, link: { id: 'lnk_1', url: 'https://dosya.dev/s/abc', lock_mode: 'view_only', access_mode: 'public', expires_at: 1791604800, created_at: 1791000000 } } };

	it('shares a file with options mapped to the API', async () => {
		const { context, calls } = fakeContext({
			params: { shareTarget: 'file', file: 'file_1', options: { expiresInDays: 7, accessCode: 'correct-horse', viewOnly: true } },
			api: [{ ...link, body: { ...link.body, link: { ...link.body.link, is_password_protected: true } } }],
		});
		const out = await createShareLink.call(context, 0);
		expect(calls[0].url).toBe('https://api.dosya.dev/api/files/file_1/share');
		expect(calls[0].body).toEqual({ expires_in_days: 7, password: 'correct-horse', lock_mode: 'view_only' });
		expect(out.json).toMatchObject({ id: 'lnk_1', url: 'https://dosya.dev/s/abc', target_type: 'file', view_only: true, access_code_required: true });
		expect(JSON.stringify(out.json)).not.toContain('correct-horse');
	});

	it('shares a folder', async () => {
		const { context, calls } = fakeContext({ params: { shareTarget: 'folder', shareFolder: 'fld_1', options: {} }, api: [link] });
		await createShareLink.call(context, 0);
		expect(calls[0].url).toBe('https://api.dosya.dev/api/folders/fld_1/share');
		expect(calls[0].body).toEqual({});
	});

	it('is never sent twice after an ambiguous failure', async () => {
		const { context, calls } = fakeContext({
			params: { shareTarget: 'file', file: 'file_1', options: {} },
			api: [{ throw: Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }) }, link],
		});
		await expect(createShareLink.call(context, 0)).rejects.toThrow('Could not reach dosya.dev');
		expect(calls).toHaveLength(1);
	});

	it('checks the access code length before calling the API', async () => {
		const { context, calls } = fakeContext({ params: { shareTarget: 'file', file: 'file_1', options: { accessCode: 'short' } } });
		await expect(createShareLink.call(context, 0)).rejects.toThrow('shorter than 8');
		expect(calls).toHaveLength(0);
	});

	it('refuses to share the workspace root as a folder', async () => {
		const { context } = fakeContext({ params: { shareTarget: 'folder', shareFolder: 'root', options: {} } });
		await expect(createShareLink.call(context, 0)).rejects.toThrow('No folder selected');
	});
});

describe('Create Share Link: SEC-F-001, options from expressions', () => {
	const ok = (link: object) => ({ status: 201, body: { ok: true, link: { id: 'lnk_1', url: 'https://dosya.dev/s/abc', lock_mode: 'none', expires_at: null, created_at: 1791000000, ...link } } });
	const run = (options: object, api: unknown[] = []) => {
		const f = fakeContext({ params: { shareTarget: 'file', file: 'file_1', options }, api: api as never });
		return { ...f, promise: createShareLink.call(f.context, 0) };
	};

	it('sends a numeric access code as text instead of dropping it', async () => {
		const { promise, calls } = run({ accessCode: 123456789 }, [ok({ is_password_protected: true })]);
		const out = await promise;
		expect(calls[0].body).toEqual({ password: '123456789' });
		expect(out.json.access_code_required).toBe(true);
	});

	it('reads "7" and "true" from an expression as 7 days and view-only', async () => {
		const { promise, calls } = run({ expiresInDays: '7', viewOnly: 'true' }, [ok({ lock_mode: 'view_only', expires_at: 1791604800 })]);
		await promise;
		expect(calls[0].body).toEqual({ expires_in_days: 7, lock_mode: 'view_only' });
	});

	it('refuses an expiry it cannot read, before any link exists', async () => {
		for (const expiresInDays of ['7 days', -1, Number.NaN, {}]) {
			const { promise, calls } = run({ expiresInDays });
			await expect(promise).rejects.toThrow(/Expires In Days/);
			expect(calls).toHaveLength(0);
		}
	});

	it('refuses a View Only value it cannot read, before any link exists', async () => {
		for (const viewOnly of ['yes', 2, {}]) {
			const { promise, calls } = run({ viewOnly });
			await expect(promise).rejects.toThrow(/View Only/);
			expect(calls).toHaveLength(0);
		}
	});

	it('refuses an access code that is not text or a number', async () => {
		const { promise, calls } = run({ accessCode: { code: 'x' } });
		await expect(promise).rejects.toThrow(/access code must be text/);
		expect(calls).toHaveLength(0);
	});

	it('revokes and fails when dosya.dev reports the link without the protection asked for', async () => {
		const { promise, calls } = run({ accessCode: 'correct-horse' }, [ok({ is_password_protected: false }), { status: 200, body: { ok: true } }]);
		await expect(promise).rejects.toThrow(/without its access code/);
		expect(calls[1]).toMatchObject({ method: 'POST', url: 'https://api.dosya.dev/api/shares/lnk_1/revoke' });
	});

	it('refuses an option that was added but evaluates to nothing, before any link exists', async () => {
		for (const [key, label] of [['accessCode', 'Access Code'], ['expiresInDays', 'Expires In Days'], ['viewOnly', 'View Only']] as const) {
			for (const value of [null, '', '   ', undefined]) {
				const { promise, calls } = run({ [key]: value });
				await expect(promise).rejects.toThrow(`${label} is empty`);
				expect(calls).toHaveLength(0);
			}
		}
	});

	it('treats an access code the answer does not confirm as missing', async () => {
		const { promise, calls } = run({ accessCode: 'correct-horse' }, [ok({}), { status: 200, body: { ok: true } }]);
		await expect(promise).rejects.toThrow(/confirmed access code/);
		expect(calls[1]).toMatchObject({ url: 'https://api.dosya.dev/api/shares/lnk_1/revoke' });
	});

	it('refuses a link that expires much later than asked', async () => {
		const tenYears = 1791000000 + 10 * 365 * 86_400;
		const { promise, calls } = run({ expiresInDays: 1 }, [ok({ expires_at: tenYears }), { status: 200, body: { ok: true } }]);
		await expect(promise).rejects.toThrow(/expires later than asked/);
		expect(calls[1]).toMatchObject({ url: 'https://api.dosya.dev/api/shares/lnk_1/revoke' });
	});

	it('accepts an expiry within a day of the one asked for', async () => {
		const { promise } = run({ expiresInDays: 1 }, [ok({ expires_at: 1791000000 + 86_400 + 3600 })]);
		await expect(promise).resolves.toBeDefined();
	});

	it('revokes a link whose answer has an id but no address', async () => {
		const { promise, calls } = run({}, [ok({ url: '' }), { status: 200, body: { ok: true } }]);
		await expect(promise).rejects.toThrow(/address/);
		expect(calls[1]).toMatchObject({ url: 'https://api.dosya.dev/api/shares/lnk_1/revoke' });
	});

	it('names the link by id, never by its address, when revoking fails', async () => {
		const { promise } = run({ accessCode: 'correct-horse' }, [ok({ is_password_protected: false }), { status: 403, body: { ok: false, error: 'Forbidden' } }]);
		const err = (await promise.catch((e: unknown) => e)) as { message: string; description?: string };
		const text = `${err.message} ${err.description ?? ''}`;
		expect(text).toContain('lnk_1');
		expect(text).not.toContain('dosya.dev/s/abc');
	});

	it('fails when a view-only link comes back downloadable', async () => {
		const { promise } = run({ viewOnly: true }, [ok({ lock_mode: 'none' }), { status: 200, body: { ok: true } }]);
		await expect(promise).rejects.toThrow(/without its view-only/);
	});
});

describe('execute', () => {
	it('keeps going with an error item per failed input when Continue On Fail is on', async () => {
		const { context } = fakeContext({
			params: { resource: 'folder', operation: 'create', workspace: 'ws_test', folder: '', name: 'Acme', options: {} },
			items: 2,
			continueOnFail: true,
			api: [
				{ status: 403, body: { ok: false, error: "You don't have permission to create folders" } },
				{ status: 201, body: { ok: true, folder: { id: 'fld_1', name: 'Acme' }, created_count: 1 } },
			],
		});
		const [out] = await new Dosya().execute.call(context);
		expect(out[0].pairedItem).toEqual({ item: 0 });
		expect(out[0].json).toMatchObject({ error: "You don't have permission to create folders", httpCode: 403 });
		expect(out[1].json).toMatchObject({ id: 'fld_1', created: true });
	});

	/**
	 * How n8n decides that an item belongs on the error output, copied from
	 * handleNodeErrorOutput in n8n-core. Releases differ, so an item has to
	 * satisfy each of them: 1.x and 2.x want no key beyond `error` and
	 * `message`, 3.x also lets `details` pass.
	 */
	const goesToErrorOutput = {
		'n8n 1.x and 2.x': (item: INodeExecutionData) => {
			const keys = Object.keys(item.json);
			return Boolean(item.error)
				|| (Boolean(item.json.error) && keys.length === 1)
				|| (Boolean(item.json.error) && Boolean(item.json.message) && keys.length === 2);
		},
		'n8n 3.x': (item: INodeExecutionData) =>
			Boolean(item.error)
			|| (Boolean(item.json.error) && Object.keys(item.json).every((key) => ['error', 'message', 'details'].includes(key))),
	};

	const failThenSucceed = (onError: 'continueRegularOutput' | 'continueErrorOutput') =>
		fakeContext({
			params: { resource: 'folder', operation: 'create', workspace: 'ws_test', folder: '', name: 'Acme', options: {} },
			items: 2,
			onError,
			api: [
				{ status: 403, body: { ok: false, error: "You don't have permission to create folders", code: 'forbidden' } },
				{ status: 201, body: { ok: true, folder: { id: 'fld_1', name: 'Acme' }, created_count: 1 } },
			],
		}).context;

	describe.each(Object.entries(goesToErrorOutput))('Continue (using error output) in %s', (_release, isErrorItem) => {
		it('sends a failed input to the error output and a finished one to the regular output', async () => {
			const [out] = await new Dosya().execute.call(failThenSucceed('continueErrorOutput'));
			expect(out.map(isErrorItem)).toEqual([true, false]);
		});
	});

	it('keeps the status and the refusal code on the error output, where a workflow can branch on them', async () => {
		const [out] = await new Dosya().execute.call(failThenSucceed('continueErrorOutput'));
		expect(out[0].pairedItem).toEqual({ item: 0 });
		expect(out[0].json).toMatchObject({
			message: "You don't have permission to create folders",
			error: { message: "You don't have permission to create folders", httpCode: 403 },
		});
		// n8n replaces the whole item with its message when `error` is set on it,
		// which would drop the status and the input's own fields.
		expect(out[0].error).toBeUndefined();
	});

	it('still routes a failure that carries no message', () => {
		for (const release of Object.values(goesToErrorOutput)) {
			expect(release({ json: routedErrorOutput(errorOutput(new Error(''))) })).toBe(true);
		}
	});

	it('keeps the flat fields when failed items stay on the regular output', async () => {
		const [out] = await new Dosya().execute.call(failThenSucceed('continueRegularOutput'));
		expect(out[0].json).toMatchObject({ error: "You don't have permission to create folders", httpCode: 403 });
		expect(out[1].json).toMatchObject({ id: 'fld_1', created: true });
	});
});

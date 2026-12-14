// YG-114: document files live in a private Supabase Storage bucket. The bucket has no policies, so only
// the server (service role key) can reach it; every read goes through an owner check first.
export type FileStorage = {
  put(path: string, bytes: Uint8Array<ArrayBuffer>, mime: string): Promise<void>;
  get(path: string): Promise<ArrayBuffer | null>;
};

export const FILE_BUCKET = 'document-files';
export const MAX_FILE_BYTES = 20 * 1024 * 1024;

// Allowed types with their leading bytes. SVG stays out: it can carry script.
const signatures: Record<string, RegExp> = {
  'image/png': /^\x89PNG\r\n\x1a\n/,
  'image/jpeg': /^\xff\xd8\xff/,
  'image/gif': /^GIF8[79]a/,
  'image/webp': /^RIFF[\s\S]{4}WEBP/,
  'application/pdf': /^%PDF-/
};

export const isAllowedFile = (mime: string, bytes: Uint8Array) =>
  Object.hasOwn(signatures, mime) && signatures[mime]!.test(String.fromCharCode(...bytes.subarray(0, 12)));

export function supabaseStorage(url: string, serviceKey: string): FileStorage {
  const object = (path: string) => `${url}/storage/v1/object/${FILE_BUCKET}/${path}`;
  const headers = { apikey: serviceKey, authorization: `Bearer ${serviceKey}` };
  return {
    async put(path, bytes, mime) {
      const response = await fetch(object(path), { method: 'POST', headers: { ...headers, 'content-type': mime }, body: bytes });
      if (!response.ok) throw new Error(`Storage write failed: ${response.status}`);
    },
    async get(path) {
      const response = await fetch(object(path), { headers });
      if (response.ok) return response.arrayBuffer();
      // Storage reports a missing object as 400 with statusCode "404" in the body, or a plain 404.
      if (response.status === 404 || response.status === 400 && (await response.text()).includes('"404"')) return null;
      throw new Error(`Storage read failed: ${response.status}`);
    }
  };
}

export function storageFromEnv(): FileStorage | undefined {
  const url = process.env.SUPABASE_URL?.trim();
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  return url && key ? supabaseStorage(url, key) : undefined;
}

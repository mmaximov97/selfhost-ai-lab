import type { FastifyRequest } from "fastify";

export async function readMultipartForm(
  request: FastifyRequest,
): Promise<{ form: FormData; fields: Map<string, string> }> {
  const form = new FormData();
  const fields = new Map<string, string>();

  for await (const part of request.parts()) {
    if (part.type === "file") {
      const chunks: Buffer[] = [];
      for await (const chunk of part.file) {
        chunks.push(Buffer.from(chunk));
      }
      const bytes = Buffer.concat(chunks);
      form.append(
        part.fieldname,
        new Blob([new Uint8Array(bytes)], { type: part.mimetype }),
        part.filename,
      );
    } else {
      const value = String(part.value);
      fields.set(part.fieldname, value);
      form.append(part.fieldname, value);
    }
  }

  return { form, fields };
}

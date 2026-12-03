export function multipartBody(parts: Array<{ name: string; value: string } | {
  name: string;
  filename: string;
  contentType: string;
  bytes: Uint8Array;
}>) {
  const boundary = "----ai-lab-test-boundary";
  const chunks: Buffer[] = [];

  for (const part of parts) {
    chunks.push(Buffer.from(`--${boundary}\r\n`));
    if ("filename" in part) {
      chunks.push(
        Buffer.from(
          [
            `Content-Disposition: form-data; name="${part.name}"; filename="${part.filename}"`,
            `Content-Type: ${part.contentType}`,
            "",
            "",
          ].join("\r\n"),
        ),
      );
      chunks.push(Buffer.from(part.bytes));
      chunks.push(Buffer.from("\r\n"));
    } else {
      chunks.push(
        Buffer.from(
          [
            `Content-Disposition: form-data; name="${part.name}"`,
            "",
            part.value,
            "",
          ].join("\r\n"),
        ),
      );
    }
  }

  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return {
    body: Buffer.concat(chunks),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

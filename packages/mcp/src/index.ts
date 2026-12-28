// Entry only, no re-exports: a bundled barrel does not await its async children (#111).
if (import.meta.main) {
  const { startStdioServer } = await import("./server.js");
  await startStdioServer();
}

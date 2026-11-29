// The launcher owns this private IPC channel. SIGTERM here runs NodeRuntime's signal handlers.
process.once("message", () => {
  if (!process.emit("SIGTERM")) process.exit(0);
});
process.channel?.unref();

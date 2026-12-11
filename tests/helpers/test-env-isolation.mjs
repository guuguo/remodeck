// Preload helper for `npm test` so inherited RemoDeck/Agent-Control shell variables
// (HOST, PORT, AGENT_CONTROL_DATA_DIR, AC_MEMORY_VAULT, host CUA binaries, etc.)
// do not leak into isolated test servers or CLI subprocesses.
for (const key of [
  "HOST",
  "PORT",
  "AGENT_CONTROL_DATA_DIR",
  "AC_MEMORY_VAULT",
  "AGENT_CONTROL_REQUIRE_AUTH",
  "CUA_DRIVER_BIN",
  "AGENT_DESKTOP_BIN",
]) {
  delete process.env[key];
}

if (!process.env.AGENT_CONTROL_NO_HOST_OPEN) {
  process.env.AGENT_CONTROL_NO_HOST_OPEN = "1";
}

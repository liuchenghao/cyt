// Prefer the ttt namespace while accepting overrides from existing installations.
export function runtimeEnv(name) {
  return process.env[`TTT_${name}`] || process.env[`CYPRESS_TAURI_${name}`]
}

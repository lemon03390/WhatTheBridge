// A start that cannot be as it was asked for does not happen. One
// line says why; the exit code is 1.
export function refuseStart(reason: string, details: object): never {
  console.error(JSON.stringify({
    event: "gateway_start_refused",
    reason,
    ...details
  }));

  process.exit(1);
}

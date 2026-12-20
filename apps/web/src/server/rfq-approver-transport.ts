// ADR-070 §6. The inbox controller is still absent from AppModule. Keep
// observation closed until registration and exact 204 handling are wired.
// Only server fixtures supply a transport. The RFQ profile cannot opt in.
export function observationTransport(): typeof fetch | null {
  return null;
}

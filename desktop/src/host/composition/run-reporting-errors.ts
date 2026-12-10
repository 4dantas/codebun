export function runReportingErrors(work: () => unknown, report: (error: unknown) => void) {
  try {
    void Promise.resolve(work()).catch(report);
  } catch (error) {
    report(error);
  }
}

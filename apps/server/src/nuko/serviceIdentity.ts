export const NUKO_SERVICE_NAME = "nuko";
/** Task Scheduler keeps its own copy; this one lets status and repair read the task back. */
export const NUKO_SERVICE_TASK_FILE = `${NUKO_SERVICE_NAME}-task.xml`;

export const nukoScheduledTaskPath = (
  path: { join(...parts: string[]): string },
  localAppData: string,
  file = NUKO_SERVICE_TASK_FILE,
): string => path.join(localAppData, NUKO_SERVICE_NAME, file);

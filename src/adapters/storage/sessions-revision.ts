let sessionsRevision = 0;
export const sessionsChanged = () => void sessionsRevision++;
export const sessionsRevisionNow = () => sessionsRevision;

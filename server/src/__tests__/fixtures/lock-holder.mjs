// A second app process for the shared conversation lock tests (issue 244). It loads conversationLock.ts (Node strips
// its types), makes the locks for the app home it is given, and does what the parent asks over IPC:
// { op: 'startRead' | 'endRead' | 'startApprove' | 'endApprove', id } is answered with { op, result }.
const [modulePath, home] = process.argv.slice(2);
const { createConversationLocks } = await import(modulePath);
const locks = createConversationLocks(home);
process.on('message', (m) => {
  const result = locks[m.op](m.id);
  process.send({ op: m.op, result: result ?? null });
});
process.on('disconnect', () => process.exit(0));
process.send({ ready: true, pid: process.pid });

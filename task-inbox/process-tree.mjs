import { spawn } from 'node:child_process';

export function createProcessTreeStopper(child, graceMs = 2000) {
  let stopping;
  let closed = false;
  child.once('close', () => { closed = true; });
  const killChild = () => { try { child.kill('SIGKILL'); } catch { /* exited */ } };

  return () => {
    if (stopping) return stopping;
    if (!child.pid) return Promise.resolve();
    if (process.platform === 'win32') {
      stopping = new Promise((resolve) => {
        try {
          const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
          killer.once('error', () => { killChild(); resolve(); });
          killer.once('close', (code) => { if (code !== 0) killChild(); resolve(); });
        } catch { killChild(); resolve(); }
      });
      return stopping;
    }
    const signalGroup = (signal) => { try { process.kill(-child.pid, signal); } catch { /* gone */ } };
    stopping = new Promise((resolve) => {
      let timer;
      const finish = () => {
        clearTimeout(timer);
        child.removeListener('close', finish);
        signalGroup('SIGKILL');
        resolve();
      };
      if (closed) { finish(); return; }
      child.once('close', finish);
      timer = setTimeout(finish, graceMs);
      signalGroup('SIGTERM');
    });
    return stopping;
  };
}

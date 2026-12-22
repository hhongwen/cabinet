// Each CLI is spawned in its own Unix process group. Termination is idempotent;
// the adapter must still wait for the child's close event before returning.
import { spawn } from 'node:child_process';

export function createProcessTreeStopper(child, graceMs = 2000) {
  let stopping;
  let closed = false;
  child.once('close', () => { closed = true; });
  return () => {
    if (stopping) return stopping;
    if (!child.pid) return Promise.resolve();
    if (process.platform === 'win32') {
      stopping = new Promise(resolve => {
        try {
          const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
            windowsHide: true, stdio: 'ignore'
          });
          killer.once('error', () => {
            try { child.kill('SIGKILL'); } catch { /* already exited */ }
            resolve();
          });
          killer.once('close', code => {
            if (code !== 0) { try { child.kill('SIGKILL'); } catch { /* already exited */ } }
            resolve();
          });
        } catch {
          try { child.kill('SIGKILL'); } catch { /* already exited */ }
          resolve();
        }
      });
      return stopping;
    }
    const signalGroup = signal => {
      try { process.kill(-child.pid, signal); } catch { /* group already gone */ }
    };
    stopping = new Promise(resolve => {
      // The parent can exit while children ignore SIGTERM. On close, always
      // signal the residual process group before considering cleanup complete.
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

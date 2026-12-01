// Run in one process so tests also work in restricted containers that cannot
// pass the Node test runner protocol through subprocess pipes.
import './cache.test';
import './download.test';
import './runtime.test';
import './keyboard.test';
import './screenshot.test';
import './acceleration.test';
import './software-boot.test';
import './linux-guard.test';
import './activation.test';
import './wsl-memory.test';

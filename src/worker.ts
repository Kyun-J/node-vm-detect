import { getNodeVMDetect } from './nodeVMDetect';
import type { VMInfo } from './nodeVMDetect';
import type { GetVMInfoOptions } from '.';

type VMInfoResponseEvent = {
  event: 'vmInfo';
  data: VMInfo;
};

type ErrorEvent = {
  event: 'error';
  error: unknown;
};

export type WorkerEvent = VMInfoResponseEvent | ErrorEvent;

type VMInfoRequestEvent = {
  event: 'vmInfo';
  data?: GetVMInfoOptions;
};

type KillEvent = {
  event: 'kill';
};

export type ParentEvent = VMInfoRequestEvent | KillEvent;

// Electron utilityProcess로 실행되면 process.send 대신 process.parentPort로 통신한다.
interface ElectronParentPort {
  on: (
    event: 'message',
    listener: (messageEvent: { data: ParentEvent }) => void,
  ) => unknown;
  postMessage: (message: unknown) => void;
}

const isElectronParentPort = (value: unknown): value is ElectronParentPort =>
  typeof value === 'object' &&
  value !== null &&
  typeof Reflect.get(value, 'on') === 'function' &&
  typeof Reflect.get(value, 'postMessage') === 'function';

const parentPort: unknown = Reflect.get(process, 'parentPort');
const electronParentPort = isElectronParentPort(parentPort)
  ? parentPort
  : undefined;

const sendEvent = (event: WorkerEvent) => {
  if (electronParentPort) {
    electronParentPort.postMessage({ event });
    return;
  }
  process.send?.({ event });
};

const handleParentEvent = (event: ParentEvent) => {
  switch (event.event) {
    case 'vmInfo':
      try {
        getNodeVMDetect(event.data?.moduleRoot)
          .info(event.data)
          .then((data) => sendEvent({ event: 'vmInfo', data }))
          .catch((error) => sendEvent({ event: 'error', error }));
      } catch (error) {
        sendEvent({ event: 'error', error });
      }
      break;
    case 'kill':
      process.exit(0);
  }
};

if (electronParentPort) {
  electronParentPort.on('message', ({ data }) => handleParentEvent(data));
} else {
  process.on('message', handleParentEvent);
}

process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));

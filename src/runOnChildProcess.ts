import { fork } from 'node:child_process';
import { createRequire } from 'node:module';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { VMInfo } from './nodeVMDetect';
import type { ParentEvent, WorkerEvent } from './worker';
import type { GetVMInfoOptions } from '.';

type ChildMessage = { event: WorkerEvent };

/** child_process와 Electron utilityProcess의 차이를 숨기는 공통 핸들 */
interface ChildHandle {
  send: (message: ParentEvent) => void;
  onMessage: (listener: (message: unknown) => void) => void;
  onExit: (listener: (code: number | null) => void) => void;
  onError: (listener: (error: Error) => void) => void;
  kill: () => void;
}

// electron은 의존성이 아니므로 사용하는 API만 최소한으로 선언한다.
declare class ElectronUtilityProcess {
  readonly pid: number | undefined;
  postMessage(message: unknown): void;
  on(event: 'message', listener: (message: unknown) => void): unknown;
  on(event: 'exit', listener: (code: number | null) => void): unknown;
  on(
    event: 'error',
    listener: (type: string, location: string) => void,
  ): unknown;
  once(event: 'spawn', listener: () => void): unknown;
  kill(): boolean;
}

interface ElectronMainModule {
  app: { isReady: () => boolean };
  utilityProcess: {
    fork: (
      modulePath: string,
      args?: string[],
      options?: { serviceName?: string },
    ) => ElectronUtilityProcess;
  };
}

const hasMethod = (target: unknown, name: string): boolean =>
  typeof target === 'object' &&
  target !== null &&
  typeof Reflect.get(target, name) === 'function';

const isElectronMainModule = (value: unknown): value is ElectronMainModule =>
  typeof value === 'object' &&
  value !== null &&
  hasMethod(Reflect.get(value, 'utilityProcess'), 'fork') &&
  hasMethod(Reflect.get(value, 'app'), 'isReady');

const isChildMessage = (message: unknown): message is ChildMessage =>
  typeof message === 'object' && message !== null && 'event' in message;

/**
 * utilityProcess를 쓸 수 있는 Electron 메인 프로세스일 때만 electron 모듈을 반환한다.
 * 렌더러·유틸리티 프로세스, 일반 Node에서는 undefined.
 */
const loadElectronMainModule = (): ElectronMainModule | undefined => {
  // 일반 Node에서도 electron npm 패키지가 설치돼 있으면 require('electron')이
  // 바이너리 경로 문자열을 반환하므로, require 성공 여부만으로는 판별할 수 없다.
  if (!process.versions.electron) {
    return undefined;
  }
  try {
    const electron: unknown = createRequire(import.meta.url)('electron');
    return isElectronMainModule(electron) ? electron : undefined;
  } catch {
    return undefined;
  }
};

const forkWithUtilityProcess = (
  electron: ElectronMainModule,
  modulePath: string,
): ChildHandle => {
  const child = electron.utilityProcess.fork(modulePath, [], {
    serviceName: 'node-vm-detect',
  });
  return {
    send: (message) => child.postMessage(message),
    onMessage: (listener) => {
      child.on('message', listener);
    },
    onExit: (listener) => {
      child.on('exit', listener);
    },
    onError: (listener) => {
      child.on('error', (type, location) => {
        listener(new Error(`Utility process error: ${type} (${location})`));
      });
    },
    kill: () => {
      // spawn 전(pid 없음)에는 kill()이 아무 동작 없이 false를 반환하므로 spawn 이후로 미룬다.
      if (child.pid === undefined) {
        child.once('spawn', () => child.kill());
        return;
      }
      child.kill();
    },
  };
};

const forkWithChildProcess = (modulePath: string): ChildHandle => {
  const child = fork(
    modulePath,
    // utilityProcess를 못 쓰는 Electron 환경(렌더러 등)에서는 Electron 바이너리를 Node 모드로 띄운다.
    process.versions.electron
      ? {
          execPath: process.execPath,
          env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        }
      : {},
  );
  return {
    send: (message) => {
      child.send(message);
    },
    onMessage: (listener) => {
      child.on('message', listener);
    },
    onExit: (listener) => {
      child.on('exit', listener);
    },
    onError: (listener) => {
      child.on('error', listener);
    },
    kill: () => {
      child.kill();
    },
  };
};

const createChildHandle = (modulePath: string): ChildHandle => {
  const electron = loadElectronMainModule();
  // utilityProcess.fork는 app ready 이후에만 호출할 수 있다.
  // ready를 기다리면 ESM main의 top-level await에서 교착되므로(ready emit이 TLA 완료를 기다림)
  // ready 전에는 child_process로 대체한다.
  if (!electron || !electron.app.isReady()) {
    return forkWithChildProcess(modulePath);
  }
  return forkWithUtilityProcess(electron, modulePath);
};

const resolveChildModulePath = (options?: GetVMInfoOptions): string => {
  if (typeof options?.runOnChild === 'string' && options.runOnChild) {
    return options.runOnChild;
  }
  return join(
    dirname(fileURLToPath(import.meta.url)),
    'node-vm-detect-child.js',
  );
};

export const runOnChildProcess = (options?: GetVMInfoOptions) => {
  // fork가 동기적으로 throw해도 reject로 전달되도록 executor 안에서 생성한다.
  return new Promise<VMInfo>((resolve, reject) => {
    const child = createChildHandle(resolveChildModulePath(options));
    const killChild = () => {
      child.send({ event: 'kill' });
      child.kill();
    };
    // 전송 실패·프로세스 에러 시 자식이 남지 않도록 kill 후 reject한다.
    const failWith = (error: unknown) => {
      child.kill();
      reject(error);
    };
    child.onMessage((message) => {
      if (!isChildMessage(message)) {
        return;
      }
      const { event } = message;
      switch (event.event) {
        case 'vmInfo':
          killChild();
          resolve(event.data);
          break;
        case 'error':
          killChild();
          reject(event.error);
          break;
      }
    });
    // 리스너가 없으면 'error' 이벤트가 부모 프로세스를 크래시시킨다.
    child.onError(failWith);
    // 응답 없이 정상 종료(code 0)하는 경우도 있으므로 exit code와 무관하게 reject한다.
    // 정상 흐름에서는 resolve/reject가 먼저 호출되므로 이후의 reject는 무시된다.
    child.onExit((code) => {
      reject(
        new Error(`Child process exited before responding (code ${code})`),
      );
    });
    try {
      child.send({ event: 'vmInfo', data: options });
    } catch (error) {
      failWith(error);
    }
  });
};

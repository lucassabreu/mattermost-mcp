import type {
  BrowserInstallationState,
  LoginBrowserContext,
  LoginBrowserCookie,
  LoginBrowserLauncher,
  LoginBrowserPage,
} from '../../src/authentication/browserLogin.js';
import { CLOSE_EVENT, LOGIN_PAGE_WAIT_CONDITION } from '../../src/authentication/constants.js';

/** Cookie scenario step: a cookie list or a read that never completes */
export type FakeCookieStep = LoginBrowserCookie[] | 'never-resolves';

export interface FakeLoginBrowserContextOptions {
  /** Scenario by read number; the last step repeats */
  cookieSteps?: FakeCookieStep[];
  gotoNeverResolves?: boolean;
  closeNeverResolves?: boolean;
  /** The context opens without a window, newPage creates the page */
  withoutInitialPage?: boolean;
  newPageNeverResolves?: boolean;
  /** newPage rejects with this error */
  newPageError?: Error;
  /** Clock for the cookie read time log */
  now?: () => number;
}

function neverResolves<T>(): Promise<T> {
  return new Promise<T>(() => undefined);
}

export class FakeLoginBrowserPage implements LoginBrowserPage {
  readonly gotoCalls: Array<{ url: string; options: { waitUntil: typeof LOGIN_PAGE_WAIT_CONDITION; timeout: number } }> = [];

  constructor(private readonly gotoNeverResolves: boolean) {}

  goto(url: string, options: { waitUntil: typeof LOGIN_PAGE_WAIT_CONDITION; timeout: number }): Promise<unknown> {
    this.gotoCalls.push({ url, options });
    return this.gotoNeverResolves ? neverResolves() : Promise.resolve(null);
  }
}

export class FakeLoginBrowserContext implements LoginBrowserContext {
  readonly cookieUrls: string[][] = [];
  readonly cookieReadTimes: number[] = [];
  closeCalls = 0;
  newPageCalls = 0;
  private openPages: FakeLoginBrowserPage[];
  /** The scenario can be changed during the test */
  readonly cookieSteps: FakeCookieStep[];
  private readonly closeListeners: Array<() => void> = [];

  constructor(private readonly options: FakeLoginBrowserContextOptions = {}) {
    this.cookieSteps = [...(options.cookieSteps ?? [[]])];
    this.openPages = options.withoutInitialPage ? [] : [new FakeLoginBrowserPage(options.gotoNeverResolves ?? false)];
  }

  get cookieReadCount(): number {
    return this.cookieUrls.length;
  }

  get firstPage(): FakeLoginBrowserPage {
    return this.openPages[0];
  }

  pages(): LoginBrowserPage[] {
    return [...this.openPages];
  }

  async newPage(): Promise<LoginBrowserPage> {
    this.newPageCalls += 1;
    if (this.options.newPageNeverResolves) {
      return neverResolves();
    }
    if (this.options.newPageError !== undefined) {
      throw this.options.newPageError;
    }
    const page = new FakeLoginBrowserPage(this.options.gotoNeverResolves ?? false);
    this.openPages.push(page);
    return page;
  }

  cookies(urls: string[]): Promise<LoginBrowserCookie[]> {
    const readIndex = this.cookieUrls.length;
    this.cookieUrls.push([...urls]);
    this.cookieReadTimes.push(this.options.now?.() ?? 0);
    const step = this.cookieSteps[Math.min(readIndex, this.cookieSteps.length - 1)];
    return step === 'never-resolves' ? neverResolves() : Promise.resolve(step.map((cookie) => ({ ...cookie })));
  }

  on(event: typeof CLOSE_EVENT, listener: () => void): unknown {
    if (event === CLOSE_EVENT) {
      this.closeListeners.push(listener);
    }
    return this;
  }

  close(): Promise<void> {
    this.closeCalls += 1;
    return this.options.closeNeverResolves ? neverResolves() : Promise.resolve();
  }

  /** The last window is closed while the Chromium process is alive, like on macOS */
  closeLastWindow(): void {
    this.openPages = [];
  }

  /** The context is closed or the browser exited */
  emitClose(): void {
    this.openPages = [];
    for (const listener of this.closeListeners) {
      listener();
    }
  }
}

export class FakeLoginBrowserLauncher implements LoginBrowserLauncher {
  readonly launchCalls: string[] = [];
  inspectCalls = 0;
  private installed: boolean;
  private readonly executablePath: string;

  constructor(
    readonly context: FakeLoginBrowserContext = new FakeLoginBrowserContext(),
    options: { installed?: boolean; executablePath?: string } = {},
  ) {
    this.installed = options.installed ?? true;
    this.executablePath = options.executablePath ?? '/fake/browsers/chromium-1243/chrome';
  }

  /** The fake installer sets the flag after a successful installation */
  markInstalled(): void {
    this.installed = true;
  }

  async inspectInstallation(): Promise<BrowserInstallationState> {
    this.inspectCalls += 1;
    return { kind: this.installed ? 'installed' : 'missing', executablePath: this.executablePath };
  }

  async launch(profileDirectory: string): Promise<LoginBrowserContext> {
    this.launchCalls.push(profileDirectory);
    return this.context;
  }
}

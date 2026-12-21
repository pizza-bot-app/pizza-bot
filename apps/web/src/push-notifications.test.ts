import { afterEach, describe, expect, it, vi } from "vitest";
import { applicationServerKey, consumeOpenThreadParam, environmentStatus } from "./push-notifications.js";

const browser = {
  isSecureContext: true,
  hasPush: true,
  isIos: false,
  isStandalone: false,
  hasDesktopBridge: false,
};

describe("environmentStatus", () => {
  it("offers push only in a secure browser with the Push API and no desktop bridge", () => {
    expect(environmentStatus(browser)).toBeUndefined();
    // An insecure page has no Push API at all, so the secure-context test must come first.
    expect(environmentStatus({ ...browser, isSecureContext: false, hasPush: false })).toBe("insecure");
    expect(
      environmentStatus({ ...browser, isSecureContext: false, hasPush: false, isIos: true }),
    ).toBe("insecure");
    expect(environmentStatus({ ...browser, hasDesktopBridge: true })).toBe("unsupported");
    expect(environmentStatus({ ...browser, hasPush: false })).toBe("unsupported");
  });

  it("asks iOS Safari tabs to install the app first", () => {
    expect(environmentStatus({ ...browser, hasPush: false, isIos: true })).toBe("install-required");
    expect(environmentStatus({ ...browser, isIos: true, isStandalone: true })).toBeUndefined();
  });
});

describe("applicationServerKey", () => {
  it("decodes unpadded base64url", () => {
    expect([...applicationServerKey("-_8")]).toEqual([0xfb, 0xff]);
    expect([...applicationServerKey("AQID")]).toEqual([1, 2, 3]);
  });
});

describe("consumeOpenThreadParam", () => {
  afterEach(() => vi.unstubAllGlobals());

  function stubLocation(href: string) {
    const replaceState = vi.fn();
    vi.stubGlobal("window", {
      location: { href },
      history: { state: { keep: true }, replaceState },
    });
    return replaceState;
  }

  it("returns the thread a notification opened and strips it from the URL", () => {
    const replaceState = stubLocation("https://pizza.example.test/?thread=t-1&x=1");
    expect(consumeOpenThreadParam()).toBe("t-1");
    expect(replaceState).toHaveBeenCalledWith({ keep: true }, "", "https://pizza.example.test/?x=1");
  });

  it("leaves an ordinary URL untouched", () => {
    const replaceState = stubLocation("https://pizza.example.test/");
    expect(consumeOpenThreadParam()).toBeUndefined();
    expect(replaceState).not.toHaveBeenCalled();
  });
});

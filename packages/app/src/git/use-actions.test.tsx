// @vitest-environment jsdom

import { act, renderHook } from "@testing-library/react";
import { createElement, Fragment } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useGitActions } from "./use-actions";

const { archiveAttempt, toast, t, workspace } = vi.hoisted(() => ({
  archiveAttempt: vi.fn(),
  toast: { error: vi.fn(), show: vi.fn() },
  t: (key: string) => key,
  workspace: {
    id: "workspace-1",
    workspaceKind: "directory",
    workspaceDirectory: "/repo",
    name: "repo",
    diffStat: null,
  },
}));

// Keep the real archive hook and its callback dependencies. Only the external archive attempt
// is observed, so this test never contacts a daemon or archives a real workspace.
vi.mock("@/workspace/workspace-archive", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/workspace/workspace-archive")>()),
  runWorkspaceArchiveAttempt: archiveAttempt,
}));
vi.mock("@/stores/session-store", () => {
  const state = { sessions: {} };
  const useSessionStore = (selector: (value: typeof state) => unknown) => selector(state);
  useSessionStore.getState = () => state;
  return { useSessionStore };
});
vi.mock("@/git/actions-workspace", () => ({
  selectGitActionsWorkspace: () => workspace,
}));
vi.mock("@/git/use-status-query", () => ({
  useCheckoutStatusQuery: () => ({ status: null, isLoading: false }),
}));
vi.mock("@/git/use-pr-status-query", () => ({
  useCheckoutPrStatusQuery: () => ({ status: null, githubFeaturesEnabled: false, forge: "github" }),
}));
vi.mock("@/git/actions-store", () => {
  const run = vi.fn(() => Promise.resolve());
  const store = {
    getStatus: () => "idle",
    commit: run,
    pull: run,
    push: run,
    pullAndPush: run,
    createPr: run,
    mergePr: run,
    enablePrAutoMerge: run,
    disablePrAutoMerge: run,
    mergeBranch: run,
    mergeFromBase: run,
  };
  return {
    useCheckoutGitActionsStore: (selector: (state: typeof store) => unknown) => selector(store),
  };
});
vi.mock("@/contexts/toast-context", () => ({
  useToast: () => toast,
}));
vi.mock("react-i18next", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-i18next")>()),
  useTranslation: () => ({ t }),
}));
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: { getItem: vi.fn(() => Promise.resolve(null)), setItem: vi.fn() },
}));

const INPUT = {
  serverId: "host-1",
  workspaceId: "workspace-1",
  cwd: "/repo",
  icons: {
    commit: createElement(Fragment),
    pull: createElement(Fragment),
    push: createElement(Fragment),
    pullAndPush: createElement(Fragment),
    merge: createElement(Fragment),
    mergeFromBase: createElement(Fragment),
    archive: createElement(Fragment),
  },
};

describe("useGitActions archive action", () => {
  beforeEach(() => archiveAttempt.mockClear());

  it("keeps the archive action stable across unrelated rerenders and still archives", () => {
    const { result, rerender } = renderHook(() => useGitActions(INPUT));
    const initialArchiveAction = result.current.archiveWorkspace;
    const initialGitActions = result.current.gitActions;

    for (let render = 0; render < 3; render += 1) {
      rerender();
      expect(result.current.archiveWorkspace).toBe(initialArchiveAction);
      expect(result.current.gitActions).toBe(initialGitActions);
    }
    expect(result.current.archiveWorkspace).not.toBeNull();
    act(() => result.current.archiveWorkspace?.());
    expect(archiveAttempt).toHaveBeenCalledTimes(1);
    expect(archiveAttempt).toHaveBeenCalledWith({
      workspace: { serverId: INPUT.serverId, workspaceId: INPUT.workspaceId },
      confirm: undefined,
      archive: expect.any(Function),
    });
  });
});

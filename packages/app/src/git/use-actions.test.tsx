// @vitest-environment jsdom

import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useGitActions } from "./use-actions";

const { archive, workspace } = vi.hoisted(() => ({
  archive: vi.fn(),
  workspace: {
    id: "workspace-1",
    workspaceKind: "directory",
    workspaceDirectory: "/repo",
    name: "repo",
    diffStat: null,
  },
}));

vi.mock("@/workspace/use-workspace-archive", () => ({
  useWorkspaceArchive: () => ({
    archive,
    isConfirming: false,
    isShowingArchiveIndicator: false,
  }),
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
  useToast: () => ({ error: vi.fn(), show: vi.fn() }),
}));
vi.mock("react-i18next", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-i18next")>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: { getItem: vi.fn(() => Promise.resolve(null)), setItem: vi.fn() },
}));

const INPUT = {
  serverId: "host-1",
  workspaceId: "workspace-1",
  cwd: "/repo",
  icons: {} as never,
};

describe("useGitActions archive action", () => {
  beforeEach(() => archive.mockClear());

  it("keeps the archive action stable across unrelated rerenders and still archives", () => {
    const { result, rerender } = renderHook(() => useGitActions(INPUT));
    const initialArchiveAction = result.current.archiveWorkspace;

    rerender();

    expect(result.current.archiveWorkspace).toBe(initialArchiveAction);
    expect(result.current.archiveWorkspace).not.toBeNull();
    act(() => result.current.archiveWorkspace?.());
    expect(archive).toHaveBeenCalledTimes(1);
  });
});

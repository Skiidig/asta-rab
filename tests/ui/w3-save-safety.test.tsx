import { act, render, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * W3 — Save reliability & session cleanup UI tests.
 *
 * Data/auth/router/toast boundaries are mocked; dialog primitives are reduced
 * to plain DOM wrappers so the tests stay focused on waiting-for-persistence
 * behavior, sign-out confirmation, and immediate cache clearing.
 */

const mocks = vi.hoisted(() => ({
  useData: vi.fn(),
  useAuth: vi.fn(),
  routerReplace: vi.fn(),
  routerPush: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  fetchCatalogItems: vi.fn(),
  fetchAhspAnalyses: vi.fn(),
}));

vi.mock("@/components/providers/auth-provider", () => ({
  useAuth: mocks.useAuth,
}));

vi.mock("@/components/providers/data-provider", () => ({
  useData: mocks.useData,
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    replace: mocks.routerReplace,
    push: mocks.routerPush,
  }),
}));

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
  }: {
    href: string;
    children?: React.ReactNode;
  }) => <a href={href}>{children}</a>,
}));

vi.mock("sonner", () => ({
  toast: {
    success: mocks.toastSuccess,
    error: mocks.toastError,
  },
}));

vi.mock("@/components/shared/confirm-dialog", () => ({
  ConfirmDialog: ({
    open,
    onOpenChange,
    title,
    description,
    confirmLabel = "Hapus",
    cancelLabel = "Batal",
    onConfirm,
  }: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    title: string;
    description?: React.ReactNode;
    confirmLabel?: string;
    cancelLabel?: string;
    onConfirm: () => void | Promise<void>;
  }) =>
    open ? (
      <div role="dialog" aria-label={title}>
        <p>{description}</p>
        <button type="button" onClick={() => onOpenChange(false)}>
          {cancelLabel}
        </button>
        <button
          type="button"
          onClick={() =>
            void Promise.resolve(onConfirm()).catch(() => undefined)
          }
        >
          {confirmLabel}
        </button>
      </div>
    ) : null,
}));

vi.mock("@/components/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children }: { children?: React.ReactNode }) => (
    <div>{children}</div>
  ),
  DropdownMenuTrigger: ({
    children,
    ...props
  }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button type="button" {...props}>
      {children}
    </button>
  ),
  DropdownMenuContent: ({ children }: { children?: React.ReactNode }) => (
    <div>{children}</div>
  ),
  DropdownMenuItem: ({
    children,
    onClick,
    disabled,
  }: {
    children?: React.ReactNode;
    onClick?: () => void;
    disabled?: boolean;
    render?: React.ReactNode;
    variant?: string;
  }) => (
    <button type="button" onClick={onClick} disabled={disabled}>
      {children}
    </button>
  ),
  DropdownMenuLabel: ({ children }: { children?: React.ReactNode }) => (
    <div>{children}</div>
  ),
  DropdownMenuSeparator: () => <hr />,
}));

vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ children }: { children?: React.ReactNode }) => (
    <div>{children}</div>
  ),
  DialogContent: ({ children }: { children?: React.ReactNode }) => (
    <div>{children}</div>
  ),
  DialogHeader: ({ children }: { children?: React.ReactNode }) => (
    <div>{children}</div>
  ),
  DialogTitle: ({ children }: { children?: React.ReactNode }) => (
    <h2>{children}</h2>
  ),
  DialogDescription: ({ children }: { children?: React.ReactNode }) => (
    <p>{children}</p>
  ),
  DialogFooter: ({ children }: { children?: React.ReactNode }) => (
    <div>{children}</div>
  ),
}));

vi.mock("@/components/ui/select", () => ({
  Select: ({ children }: { children?: React.ReactNode }) => (
    <div>{children}</div>
  ),
  SelectTrigger: ({
    children,
    id,
  }: {
    children?: React.ReactNode;
    id?: string;
  }) => <div id={id}>{children}</div>,
  SelectValue: () => null,
  SelectContent: ({ children }: { children?: React.ReactNode }) => (
    <div>{children}</div>
  ),
  SelectItem: ({ children }: { children?: React.ReactNode }) => (
    <div>{children}</div>
  ),
}));

vi.mock("@/lib/supabase/catalog", () => ({
  fetchCatalogItems: mocks.fetchCatalogItems,
  createCatalogItemRecord: vi.fn(),
  updateCatalogItemRecord: vi.fn(),
  deleteCatalogItemRecord: vi.fn(),
}));

vi.mock("@/lib/supabase/ahsp", () => ({
  fetchAhspAnalyses: mocks.fetchAhspAnalyses,
  fetchAhspAnalysisById: vi.fn(),
  createAhspAnalysisRecord: vi.fn(),
  updateAhspAnalysisRecord: vi.fn(),
  deleteAhspAnalysisRecord: vi.fn(),
  createAhspComponentRecord: vi.fn(),
  updateAhspComponentRecord: vi.fn(),
  deleteAhspComponentRecord: vi.fn(),
}));

import { UserMenu } from "@/components/layout/user-menu";
import { RabDocumentDialog } from "@/components/rab/rab-document-dialog";
import { useAhsp } from "@/hooks/use-ahsp";
import { useCatalog } from "@/hooks/use-catalog";
import { clearSessionCaches } from "@/lib/session-caches";

const document = {
  id: "doc-1",
  number: "RAB-2026-1",
  projectId: "project-1",
  projectName: "Proyek Uji",
  title: "Judul Lama",
  date: "2026-01-15",
  total: 0,
  itemCount: 0,
  createdAt: "2026-01-01T00:00:00.000Z",
};

function dialogData(updateDocument: ReturnType<typeof vi.fn>) {
  return {
    status: "ready",
    error: null,
    projects: [{ id: "project-1", name: "Proyek Uji" }],
    createDocument: vi.fn(),
    updateDocument,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  act(() => {
    clearSessionCaches();
  });
  mocks.useAuth.mockReturnValue({
    status: "authenticated",
    user: { id: "user-a", email: "user-a@example.com" },
    displayName: "Pengguna A",
    signOut: vi.fn().mockResolvedValue(undefined),
  });
});

describe("RabDocumentDialog metadata persistence", () => {
  it("does not toast success or close before updateDocument resolves", async () => {
    const user = userEvent.setup();
    let resolveWrite!: (updated: typeof document) => void;
    const updateDocument = vi.fn(
      () =>
        new Promise<typeof document>((resolve) => {
          resolveWrite = resolve;
        }),
    );
    mocks.useData.mockReturnValue(dialogData(updateDocument));
    const onOpenChange = vi.fn();

    render(
      <RabDocumentDialog
        open
        onOpenChange={onOpenChange}
        document={document as never}
      />,
    );
    await user.click(
      screen.getByRole("button", { name: "Simpan Perubahan" }),
    );

    expect(updateDocument).toHaveBeenCalledTimes(1);
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();

    await act(async () => {
      resolveWrite({ ...document, title: "Judul Baru" });
    });
    await waitFor(() => {
      expect(mocks.toastSuccess).toHaveBeenCalledWith(
        "Dokumen RAB diperbarui",
        expect.objectContaining({}),
      );
      expect(onOpenChange).toHaveBeenCalledWith(false);
    });
  });

  it("shows the persistence error inline and keeps the dialog open on failure", async () => {
    const user = userEvent.setup();
    const updateDocument = vi
      .fn()
      .mockRejectedValue(new Error("Koneksi terputus"));
    mocks.useData.mockReturnValue(dialogData(updateDocument));
    const onOpenChange = vi.fn();

    render(
      <RabDocumentDialog
        open
        onOpenChange={onOpenChange}
        document={document as never}
      />,
    );
    await user.click(
      screen.getByRole("button", { name: "Simpan Perubahan" }),
    );

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("Koneksi terputus");
    });
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();
  });
});

describe("UserMenu sign-out persistence guard", () => {
  it("flushes pending writes before signOut and navigation", async () => {
    const user = userEvent.setup();
    const order: string[] = [];
    const flushAllPendingWrites = vi.fn(async () => {
      order.push("flush");
    });
    const signOut = vi.fn(async () => {
      order.push("signOut");
    });
    mocks.routerReplace.mockImplementation(() => {
      order.push("replace");
    });
    mocks.useData.mockReturnValue({ flushAllPendingWrites });
    mocks.useAuth.mockReturnValue({
      user: { email: "user-a@example.com" },
      displayName: "Pengguna A",
      signOut,
    });

    render(<UserMenu />);
    await user.click(screen.getByRole("button", { name: "Keluar" }));

    await waitFor(() => {
      expect(order).toEqual(["flush", "signOut", "replace"]);
    });
    expect(mocks.routerReplace).toHaveBeenCalledWith("/login");
  });

  it("asks for confirmation when pending writes cannot be flushed", async () => {
    const user = userEvent.setup();
    const flushAllPendingWrites = vi
      .fn()
      .mockRejectedValue(new Error("offline saat menyimpan"));
    const signOut = vi.fn().mockResolvedValue(undefined);
    mocks.useData.mockReturnValue({ flushAllPendingWrites });
    mocks.useAuth.mockReturnValue({
      user: { email: "user-a@example.com" },
      displayName: "Pengguna A",
      signOut,
    });

    render(<UserMenu />);
    await user.click(screen.getByRole("button", { name: "Keluar" }));

    const dialog = await screen.findByRole("dialog", {
      name: "Keluar tanpa menyimpan perubahan?",
    });
    expect(dialog).toHaveTextContent("offline saat menyimpan");
    expect(signOut).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Tetap keluar" }));
    await waitFor(() => {
      expect(signOut).toHaveBeenCalledTimes(1);
      expect(mocks.routerReplace).toHaveBeenCalledWith("/login");
    });
  });

  it("cancelling the discard confirmation keeps the user signed in", async () => {
    const user = userEvent.setup();
    const flushAllPendingWrites = vi
      .fn()
      .mockRejectedValue(new Error("offline"));
    const signOut = vi.fn().mockResolvedValue(undefined);
    mocks.useData.mockReturnValue({ flushAllPendingWrites });
    mocks.useAuth.mockReturnValue({
      user: { email: "user-a@example.com" },
      displayName: "Pengguna A",
      signOut,
    });

    render(<UserMenu />);
    await user.click(screen.getByRole("button", { name: "Keluar" }));
    await screen.findByRole("dialog", {
      name: "Keluar tanpa menyimpan perubahan?",
    });
    await user.click(screen.getByRole("button", { name: "Batal" }));

    expect(
      screen.queryByRole("dialog", {
        name: "Keluar tanpa menyimpan perubahan?",
      }),
    ).toBeNull();
    expect(signOut).not.toHaveBeenCalled();
  });
});

describe("Session cache cleanup on sign-out", () => {
  it("clears the catalog memory cache immediately so the next mount refetches", async () => {
    mocks.fetchCatalogItems.mockResolvedValue([
      {
        id: "c1",
        name: "Semen",
        category: "Material",
        unit: "m2",
        unitPrice: 1000,
        description: "",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ]);

    const first = renderHook(() => useCatalog());
    await waitFor(() => expect(first.result.current.status).toBe("ready"));
    expect(mocks.fetchCatalogItems).toHaveBeenCalledTimes(1);
    first.unmount();

    act(() => {
      clearSessionCaches();
    });

    const second = renderHook(() => useCatalog());
    await waitFor(() => expect(second.result.current.status).toBe("ready"));
    expect(mocks.fetchCatalogItems).toHaveBeenCalledTimes(2);
    second.unmount();
  });

  it("clears the AHSP memory cache immediately so the next mount refetches", async () => {
    mocks.fetchAhspAnalyses.mockResolvedValue([
      {
        id: "a1",
        name: "Analisis",
        category: "Lainnya",
        unit: "m2",
        description: "",
        components: [],
      },
    ]);

    const first = renderHook(() => useAhsp());
    await waitFor(() => expect(first.result.current.status).toBe("ready"));
    expect(mocks.fetchAhspAnalyses).toHaveBeenCalledTimes(1);
    first.unmount();

    act(() => {
      clearSessionCaches();
    });

    const second = renderHook(() => useAhsp());
    await waitFor(() => expect(second.result.current.status).toBe("ready"));
    expect(mocks.fetchAhspAnalyses).toHaveBeenCalledTimes(2);
    second.unmount();
  });
});

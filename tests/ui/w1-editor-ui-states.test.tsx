import { useState } from "react";

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { CompanyProfile } from "@/lib/profile";
import { calculateRabTotal } from "@/lib/rab-calc";
import type { RabDocumentDetail, RabWorkItem } from "@/types";

/**
 * W7 — Editor UI states.
 *
 * Data/auth/router/toast boundaries are mocked so the real editor components
 * render against a controlled workspace. The four secondary picker dialogs in
 * `RabEditor` are stubbed because this file asserts editor shell states, not
 * picker flows (they are only mounted when opened).
 */
const mocks = vi.hoisted(() => ({
  useData: vi.fn(),
  useDocumentSaveState: vi.fn(),
  useAuth: vi.fn(),
  routerPush: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  toastInfo: vi.fn(),
}));

vi.mock("@/components/providers/data-provider", () => ({
  useData: mocks.useData,
  useDocumentSaveState: mocks.useDocumentSaveState,
}));

vi.mock("@/components/providers/auth-provider", () => ({
  useAuth: mocks.useAuth,
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mocks.routerPush }),
}));

vi.mock("sonner", () => ({
  toast: {
    success: mocks.toastSuccess,
    error: mocks.toastError,
    info: mocks.toastInfo,
  },
}));

vi.mock("@/components/rab/catalog-picker-dialog", () => ({
  CatalogPickerDialog: () => null,
}));
vi.mock("@/components/rab/ahsp-picker-dialog", () => ({
  AhspPickerDialog: () => null,
}));
vi.mock("@/components/rab/duplicate-document-dialog", () => ({
  DuplicateDocumentDialog: () => null,
}));
vi.mock("@/components/rab/compare-documents-dialog", () => ({
  CompareDocumentsDialog: () => null,
}));

import { useAuth } from "@/components/providers/auth-provider";
import {
  useData,
  useDocumentSaveState,
} from "@/components/providers/data-provider";
import { DocumentHeader } from "@/components/rab/editor/document-header";
import { CreateGroupDialog } from "@/components/rab/editor/group-dialogs";
import { NumberInput } from "@/components/rab/editor/number-input";
import { RabEditor } from "@/components/rab/editor/rab-editor";
import { SaveStatusIndicator } from "@/components/rab/editor/save-status";
import { WorkItemsTable } from "@/components/rab/editor/work-items-table";
import type { DocumentSaveState } from "@/lib/save-status";

type DataValue = ReturnType<typeof useData>;

const DOC_ID = "doc-1";

function makeItem(id: string, overrides: Partial<RabWorkItem> = {}): RabWorkItem {
  return {
    id,
    description: `Pekerjaan ${id}`,
    volume: 1,
    unit: "m2",
    unitPrice: 1000,
    ...overrides,
  };
}

function makeDocument(items: RabWorkItem[] = []): RabDocumentDetail {
  return {
    id: DOC_ID,
    number: "RAB-001",
    title: "RAB Gedung A",
    projectId: "proj-1",
    projectName: "Proyek Gedung A",
    date: "2026-01-15",
    total: calculateRabTotal(items),
    itemCount: items.length,
    createdAt: "2026-01-01T00:00:00.000Z",
    client: "Klien A",
    location: "Jakarta",
    items,
  };
}

function makeData(overrides: Partial<DataValue> = {}): DataValue {
  return {
    status: "ready",
    error: null,
    projects: [],
    documents: [],
    migration: null,
    refresh: vi.fn().mockResolvedValue(undefined),
    dismissMigration: vi.fn(),
    runMigration: vi.fn(),
    getProject: () => undefined,
    getDocument: () => undefined,
    getDocumentsForProject: () => [],
    getDocumentDetail: () => undefined,
    ensureDocumentItems: vi.fn().mockResolvedValue([]),
    ensureDocumentsLoaded: vi.fn().mockResolvedValue(undefined),
    getDocumentItemsStatus: () => "ready",
    getDocumentItemsError: () => null,
    createProject: vi.fn(),
    updateProject: vi.fn(),
    deleteProject: vi.fn(),
    createDocument: vi.fn(),
    updateDocument: vi.fn().mockResolvedValue(makeDocument()),
    deleteDocument: vi.fn(),
    duplicateDocument: vi.fn(),
    addWorkItem: vi.fn().mockResolvedValue(makeItem("added-1")),
    createGroupWithItem: vi.fn().mockResolvedValue(makeItem("group-item-1")),
    renameGroup: vi.fn().mockResolvedValue(undefined),
    moveItemToGroup: vi.fn().mockResolvedValue(undefined),
    reorderItem: vi.fn().mockResolvedValue(undefined),
    updateWorkItem: vi.fn(),
    removeWorkItem: vi.fn().mockResolvedValue(undefined),
    importDocument: vi.fn(),
    getDocumentSaveState: () => ({ phase: "saved" }),
    retryDocumentSave: vi.fn().mockResolvedValue(undefined),
    flushDocumentWrites: vi.fn().mockResolvedValue(undefined),
    flushAllPendingWrites: vi.fn().mockResolvedValue(undefined),
    getExportSnapshot: vi.fn().mockResolvedValue(undefined),
    getComparisonSnapshot: vi.fn().mockResolvedValue([undefined, undefined]),
    ...overrides,
  };
}

function installData(overrides: Partial<DataValue> = {}): DataValue {
  const data = makeData(overrides);
  vi.mocked(useData).mockReturnValue(data);
  return data;
}

const emptyCompanyProfile: CompanyProfile = {
  name: "",
  address: "",
  phone: "",
  email: "",
  currency: "IDR",
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(useDocumentSaveState).mockReturnValue({ phase: "saved" });
  vi.mocked(useAuth).mockReturnValue({
    status: "authenticated",
    user: null,
    session: null,
    displayName: "Pengguna",
    companyProfile: emptyCompanyProfile,
    saveProfileSettings: vi.fn().mockResolvedValue(undefined),
    signIn: vi.fn().mockResolvedValue(undefined),
    signUp: vi.fn().mockResolvedValue({ needsEmailConfirmation: false }),
    signOut: vi.fn().mockResolvedValue(undefined),
  });
  installData();
});

describe("RabEditor loading & lazy skeleton states", () => {
  it("renders EditorLoading while the workspace is loading", () => {
    installData({
      status: "loading",
      getDocumentDetail: () => undefined,
    });

    const { container } = render(<RabEditor documentId={DOC_ID} />);

    const loading = container.querySelector(
      '[aria-label="Memuat dokumen RAB"]',
    );
    expect(loading).not.toBeNull();
    expect(loading).toHaveAttribute("aria-busy", "true");
    expect(container.querySelector('[data-slot="skeleton"]')).not.toBeNull();
    expect(screen.queryByText("Dokumen RAB tidak ditemukan")).toBeNull();
  });

  it("renders ItemsLoading and a summary skeleton while items load", () => {
    const doc = makeDocument([]);
    const ensureDocumentItems = vi.fn().mockResolvedValue([]);
    installData({
      getDocumentDetail: () => doc,
      getDocumentItemsStatus: () => "loading",
      getDocumentItemsError: () => null,
      ensureDocumentItems,
    });

    const { container } = render(<RabEditor documentId={DOC_ID} />);

    const loading = container.querySelector(
      '[aria-label="Memuat item pekerjaan"]',
    );
    expect(loading).not.toBeNull();
    expect(loading).toHaveAttribute("aria-busy", "true");
    // Summary skeleton branch (h-36) is shown instead of RabSummary.
    expect(
      container.querySelector('[data-slot="skeleton"].h-36'),
    ).not.toBeNull();
    expect(screen.queryByText("Rekap Anggaran per Kelompok")).toBeNull();
    expect(screen.queryByText("Belum ada pekerjaan")).toBeNull();
    // Lazy load is only triggered from idle, never while already loading.
    expect(ensureDocumentItems).not.toHaveBeenCalled();
  });

  it("renders RabNotFound for an unknown document once ready", () => {
    installData({
      status: "ready",
      getDocumentDetail: () => undefined,
    });

    render(<RabEditor documentId="doc-hilang" />);

    expect(screen.getByText("Dokumen RAB tidak ditemukan")).toBeInTheDocument();
    expect(
      screen.getByText(/Dokumen dengan ID "doc-hilang" tidak tersedia/),
    ).toBeInTheDocument();
  });
});

describe("RabEditor empty state", () => {
  it("shows EmptyState with primary and secondary actions for 0 items", () => {
    const doc = makeDocument([]);
    installData({
      getDocumentDetail: () => doc,
      getDocumentItemsStatus: () => "ready",
    });

    render(<RabEditor documentId={DOC_ID} />);

    expect(screen.getByText("Belum ada pekerjaan")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /Tambah Pekerjaan/ }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /Pilih dari Katalog/ }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /Pilih dari AHSP/ }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /Tambah Kelompok/ }),
    ).toBeInTheDocument();
  });

  it("guards the primary add button against double-submit while pending", async () => {
    const user = userEvent.setup();
    const doc = makeDocument([]);
    let resolveAdd: (item: RabWorkItem) => void = () => {};
    const addWorkItem = vi.fn(
      () =>
        new Promise<RabWorkItem>((resolve) => {
          resolveAdd = resolve;
        }),
    );
    installData({
      getDocumentDetail: () => doc,
      getDocumentItemsStatus: () => "ready",
      addWorkItem,
    });

    render(<RabEditor documentId={DOC_ID} />);
    const button = screen.getByRole("button", { name: /Tambah Pekerjaan/ });

    await user.click(button);

    expect(addWorkItem).toHaveBeenCalledTimes(1);
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("aria-busy", "true");
    expect(button).toHaveTextContent("Menambahkan…");

    // A second activation (even bypassing `disabled`) must not re-submit.
    fireEvent.click(button);
    expect(addWorkItem).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveAdd(makeItem("new-1"));
    });
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /Tambah Pekerjaan/ }),
      ).not.toBeDisabled();
    });
  });
});

describe("RabEditor error banners", () => {
  it("workspace error renders DataError and retry calls refresh", async () => {
    const user = userEvent.setup();
    const refresh = vi.fn().mockResolvedValue(undefined);
    installData({
      status: "error",
      error: "Gagal memuat dari Supabase",
      getDocumentDetail: () => undefined,
      refresh,
    });

    render(<RabEditor documentId={DOC_ID} />);

    expect(screen.getByText("Gagal memuat data")).toBeInTheDocument();
    expect(screen.getByText("Gagal memuat dari Supabase")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /Coba lagi/ }));
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("items error renders DataError and retry calls ensureDocumentItems", async () => {
    const user = userEvent.setup();
    const doc = makeDocument([]);
    const ensureDocumentItems = vi.fn().mockResolvedValue([]);
    installData({
      getDocumentDetail: () => doc,
      getDocumentItemsStatus: () => "error",
      getDocumentItemsError: () => "Item gagal dimuat",
      ensureDocumentItems,
    });

    const { container } = render(<RabEditor documentId={DOC_ID} />);

    expect(screen.getByText("Item gagal dimuat")).toBeInTheDocument();
    expect(
      container.querySelector('[aria-label="Memuat item pekerjaan"]'),
    ).toBeNull();
    expect(screen.queryByText("Rekap Anggaran per Kelompok")).toBeNull();
    expect(ensureDocumentItems).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: /Coba lagi/ }));
    expect(ensureDocumentItems).toHaveBeenCalledTimes(1);
    expect(ensureDocumentItems).toHaveBeenCalledWith(DOC_ID);
  });
});

describe("SaveStatusIndicator", () => {
  it.each([
    ["saved", "Semua perubahan tersimpan"],
    ["pending", "Menunggu penyimpanan…"],
    ["saving", "Menyimpan…"],
  ] as const)("renders the %s phase", (phase, text) => {
    vi.mocked(useDocumentSaveState).mockReturnValue({ phase });
    render(<SaveStatusIndicator documentId={DOC_ID} />);
    expect(screen.getByText(text)).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Coba lagi/ }),
    ).toBeNull();
  });

  it("error phase shows message and guards retry against double-click", async () => {
    const user = userEvent.setup();
    let resolveRetry: () => void = () => {};
    const retryDocumentSave = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveRetry = resolve;
        }),
    );
    installData({ retryDocumentSave });
    vi.mocked(useDocumentSaveState).mockReturnValue({
      phase: "error",
      message: "Jaringan putus",
    } satisfies DocumentSaveState);

    render(<SaveStatusIndicator documentId={DOC_ID} />);

    expect(screen.getByText("Gagal menyimpan")).toBeInTheDocument();
    expect(screen.getByText(/Jaringan putus/)).toBeInTheDocument();

    const button = screen.getByRole("button", { name: /Coba lagi/ });
    await user.click(button);

    expect(retryDocumentSave).toHaveBeenCalledTimes(1);
    expect(retryDocumentSave).toHaveBeenCalledWith(DOC_ID);
    expect(button).toBeDisabled();
    expect(button).toHaveTextContent("Mencoba…");

    fireEvent.click(button);
    expect(retryDocumentSave).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveRetry();
    });
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /Coba lagi/ }),
      ).not.toBeDisabled();
    });
  });
});

describe("DocumentHeader inline title editing", () => {
  function renderHeader(onTitleChange: (title: string) => void) {
    const doc = makeDocument([]);
    return render(
      <DocumentHeader
        document={doc}
        title={doc.title}
        onTitleChange={onTitleChange}
      />,
    );
  }

  async function openTitleEditor(user: ReturnType<typeof userEvent.setup>) {
    await user.click(
      screen.getByRole("button", { name: /RAB Gedung A/ }),
    );
    return screen.getByLabelText("Judul dokumen RAB");
  }

  it("Enter commits the trimmed title", async () => {
    const user = userEvent.setup();
    const onTitleChange = vi.fn();
    renderHeader(onTitleChange);

    const input = await openTitleEditor(user);
    fireEvent.change(input, { target: { value: "  Judul Baru  " } });
    input.focus();
    await user.keyboard("{Enter}");

    expect(onTitleChange).toHaveBeenCalledTimes(1);
    expect(onTitleChange).toHaveBeenCalledWith("Judul Baru");
    expect(screen.queryByLabelText("Judul dokumen RAB")).toBeNull();
  });

  it("Escape reverts without calling onTitleChange", async () => {
    const user = userEvent.setup();
    const onTitleChange = vi.fn();
    renderHeader(onTitleChange);

    const input = await openTitleEditor(user);
    fireEvent.change(input, { target: { value: "Judul Lain" } });
    input.focus();
    await user.keyboard("{Escape}");

    expect(onTitleChange).not.toHaveBeenCalled();
    expect(screen.queryByLabelText("Judul dokumen RAB")).toBeNull();
    expect(
      screen.getByRole("button", { name: /RAB Gedung A/ }),
    ).toBeInTheDocument();
  });

  it("whitespace-only title reverts to the previous title", async () => {
    const user = userEvent.setup();
    const onTitleChange = vi.fn();
    renderHeader(onTitleChange);

    const input = await openTitleEditor(user);
    fireEvent.change(input, { target: { value: "   " } });
    input.focus();
    await user.keyboard("{Enter}");

    expect(onTitleChange).not.toHaveBeenCalled();
    expect(screen.queryByLabelText("Judul dokumen RAB")).toBeNull();
  });
});

describe("NumberInput dirty-form guards", () => {
  function renderNumberInput(onChange: (value: number | null) => void) {
    render(
      <NumberInput value={5} onChange={onChange} ariaLabel="Volume uji" />,
    );
    return screen.getByLabelText("Volume uji");
  }

  it("focus + blur without changes does not call onChange", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    const input = renderNumberInput(onChange);

    await user.click(input);
    await user.tab();

    expect(onChange).not.toHaveBeenCalled();
  });

  it("typing a negative value preserves the draft without calling onChange", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    const input = renderNumberInput(onChange);

    await user.click(input);
    fireEvent.change(input, { target: { value: "-5" } });

    expect(input).toHaveValue("-5");
    expect(onChange).not.toHaveBeenCalled();

    fireEvent.blur(input);
    expect(input).toHaveValue("5");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("typing an invalid draft (1,2,3) preserves it without clobbering to 0", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    const input = renderNumberInput(onChange);

    await user.click(input);
    fireEvent.change(input, { target: { value: "1,2,3" } });

    expect(input).toHaveValue("1,2,3");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("clearing the field calls onChange(null)", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    const input = renderNumberInput(onChange);

    await user.click(input);
    fireEvent.change(input, { target: { value: "" } });

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(null);
  });

  it("a valid change reports the parsed number", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    const input = renderNumberInput(onChange);

    await user.click(input);
    fireEvent.change(input, { target: { value: "7" } });

    expect(onChange).toHaveBeenCalledWith(7);
  });
});

describe("CreateGroupDialog validation", () => {
  it("empty submit shows the validation error and does not call onSubmit", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const onOpenChange = vi.fn();
    render(
      <CreateGroupDialog
        state={{ mode: "group" }}
        onOpenChange={onOpenChange}
        onSubmit={onSubmit}
      />,
    );

    await user.click(
      screen.getByRole("button", { name: "Tambah Kelompok" }),
    );

    expect(
      await screen.findByText("Nama kelompok wajib diisi."),
    ).toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("whitespace-only submit shows the validation error", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    render(
      <CreateGroupDialog
        state={{ mode: "group" }}
        onOpenChange={vi.fn()}
        onSubmit={onSubmit}
      />,
    );

    fireEvent.change(screen.getByLabelText("Nama Kelompok"), {
      target: { value: "   " },
    });
    await user.click(
      screen.getByRole("button", { name: "Tambah Kelompok" }),
    );

    expect(
      await screen.findByText("Nama kelompok wajib diisi."),
    ).toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("valid submit trims the name, calls onSubmit, and closes", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const onOpenChange = vi.fn();
    render(
      <CreateGroupDialog
        state={{ mode: "group" }}
        onOpenChange={onOpenChange}
        onSubmit={onSubmit}
      />,
    );

    fireEvent.change(screen.getByLabelText("Nama Kelompok"), {
      target: { value: "  Kelompok Baru  " },
    });
    await user.click(
      screen.getByRole("button", { name: "Tambah Kelompok" }),
    );

    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ groupName: "Kelompok Baru" }),
    );
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});

/** Stateful table so description edits/results behave like the real store. */
function TableHarness({ initialItems }: { initialItems: RabWorkItem[] }) {
  const [items, setItems] = useState(initialItems);
  return (
    <WorkItemsTable
      items={items}
      total={calculateRabTotal(items)}
      onChangeItem={(id, patch) =>
        setItems((prev) =>
          prev.map((entry) =>
            entry.id === id ? { ...entry, ...patch } : entry,
          ),
        )
      }
      onRemoveItem={vi.fn()}
      onAddItem={vi.fn()}
    />
  );
}

function renderStaticTable(items: RabWorkItem[]) {
  return render(
    <WorkItemsTable
      items={items}
      total={calculateRabTotal(items)}
      onChangeItem={vi.fn()}
      onRemoveItem={vi.fn()}
      onAddItem={vi.fn()}
    />,
  );
}

const groupedItems = [
  makeItem("item-1", {
    description: "Pondasi batu kali",
    groupName: "GRUP A",
  }),
  makeItem("item-2", {
    description: "Pondasi sloof",
    groupName: "GRUP A",
  }),
  makeItem("item-3", {
    description: "Pengecatan dinding",
    groupName: "GRUP B",
  }),
];

describe("WorkItemsTable keyboard navigation", () => {
  it("Enter / Shift+Enter / ArrowDown / ArrowUp move within the same column", async () => {
    const user = userEvent.setup();
    renderStaticTable([
      makeItem("item-1", { description: "Alpha" }),
      makeItem("item-2", { description: "Beta" }),
      makeItem("item-3", { description: "Gamma" }),
    ]);

    const description = (n: number) =>
      screen.getByLabelText(`Uraian pekerjaan baris ${n}`);
    const volume = (n: number) => screen.getByLabelText(`Volume baris ${n}`);
    const price = (n: number) =>
      screen.getByLabelText(`Harga satuan baris ${n}`);
    const unit = (n: number) =>
      screen.getByRole("button", { name: `Satuan baris ${n}` });

    description(1).focus();
    await user.keyboard("{Enter}");
    expect(document.activeElement).toBe(description(2));

    await user.keyboard("{Shift>}{Enter}{/Shift}");
    expect(document.activeElement).toBe(description(1));

    volume(1).focus();
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(volume(2));

    price(2).focus();
    await user.keyboard("{ArrowUp}");
    expect(document.activeElement).toBe(price(1));

    unit(1).focus();
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(unit(2));
  });

  it("row action menu button stays out of the Tab flow (tabIndex -1)", () => {
    renderStaticTable([makeItem("item-1", { description: "Alpha" })]);

    const menuButton = screen.getByRole("button", {
      name: "Aksi baris 1: Alpha",
    });
    expect(menuButton).toHaveAttribute("tabindex", "-1");
  });
});

describe("WorkItemsTable search & collapse", () => {
  it("search filters rows and disables collapse buttons", async () => {
    const user = userEvent.setup();
    const { container } = render(<TableHarness initialItems={groupedItems} />);

    expect(
      screen.getByRole("button", { name: "Lipat semua" }),
    ).not.toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Buka semua" }),
    ).not.toBeDisabled();

    await user.type(screen.getByLabelText("Cari pekerjaan"), "pondasi");

    const visibleIds = Array.from(
      container.querySelectorAll("tr[data-item-id]"),
    ).map((row) => row.getAttribute("data-item-id"));
    expect(visibleIds).toEqual(["item-1", "item-2"]);
    expect(screen.getByText(/2 dari 3 pekerjaan/)).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Lipat semua" }),
    ).toBeDisabled();
    expect(screen.getByRole("button", { name: "Buka semua" })).toBeDisabled();
  });

  it("keeps the actively focused row visible even when edited out of the match", async () => {
    const user = userEvent.setup();
    const { container } = render(<TableHarness initialItems={groupedItems} />);

    await user.type(screen.getByLabelText("Cari pekerjaan"), "pondasi");

    const input = screen.getByLabelText("Uraian pekerjaan baris 1");
    await user.click(input);
    fireEvent.change(input, { target: { value: "renovasi total" } });

    // Still focused (and forced by the search filter) despite not matching.
    expect(
      container.querySelector('tr[data-item-id="item-1"]'),
    ).not.toBeNull();
    expect(document.activeElement).toBe(input);
    expect(input).toHaveValue("renovasi total");

    fireEvent.blur(input);
    await waitFor(() => {
      expect(
        container.querySelector('tr[data-item-id="item-1"]'),
      ).toBeNull();
    });
  });
});

describe("WorkItemsTable virtualization threshold", () => {
  it("renders 60 rows directly without virtual spacers", () => {
    const items = Array.from({ length: 60 }, (_, i) =>
      makeItem(`item-${i + 1}`, { description: `Item ke-${i + 1}` }),
    );
    const { container } = renderStaticTable(items);

    expect(container.querySelector("[data-virtual-spacer]")).toBeNull();
    expect(container.querySelectorAll("tr[data-item-id]")).toHaveLength(60);
  });

  it("virtualizes 100 rows with spacers and mounts only a bounded subset", () => {
    const items = Array.from({ length: 100 }, (_, i) =>
      makeItem(`item-${i + 1}`, { description: `Item ke-${i + 1}` }),
    );

    // jsdom reports clientHeight/clientWidth as 0, and TanStack Virtual
    // measures the scroll container eagerly (overriding `initialRect`), so
    // give the table's scroll region a viewport size for this render only.
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get() {
        return this.classList?.contains("overflow-auto") ? 600 : 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get() {
        return this.classList?.contains("overflow-auto") ? 960 : 0;
      },
    });

    try {
      const { container } = renderStaticTable(items);

      expect(container.querySelector("[data-virtual-spacer]")).not.toBeNull();
      const mounted = container.querySelectorAll("tr[data-item-id]");
      expect(mounted.length).toBeGreaterThan(0);
      expect(mounted.length).toBeLessThan(100);
    } finally {
      Reflect.deleteProperty(HTMLElement.prototype, "clientHeight");
      Reflect.deleteProperty(HTMLElement.prototype, "clientWidth");
    }
  });
});

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { CompanyProfile } from "@/lib/profile";
import { calculateRabTotal } from "@/lib/rab-calc";
import type { RabDocumentDetail, RabWorkItem } from "@/types";

/**
 * W2-4 — Editor keyboard accessibility, ARIA virtualization, dialog
 * describedby/focus-return, inline title focus, and NumberInput validity.
 * Data/auth/router/toast boundaries are mocked so the real editor
 * components render against a controlled workspace.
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

import { useAuth } from "@/components/providers/auth-provider";
import { useData, useDocumentSaveState } from "@/components/providers/data-provider";
import { DocumentHeader } from "@/components/rab/editor/document-header";
import {
  CreateGroupDialog,
  MoveItemToGroupDialog,
  RenameGroupDialog,
} from "@/components/rab/editor/group-dialogs";
import { NumberInput } from "@/components/rab/editor/number-input";
import { WorkItemsTable } from "@/components/rab/editor/work-items-table";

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
  vi.mocked(useData).mockReturnValue(makeData());
});

const groupedItems = [
  makeItem("item-1", { description: "Pondasi batu kali", groupName: "GRUP A" }),
  makeItem("item-2", { description: "Pondasi sloof", groupName: "GRUP A" }),
  makeItem("item-3", { description: "Pengecatan dinding", groupName: "GRUP B" }),
];

function renderTable(
  items: RabWorkItem[],
  overrides: {
    onReorderItem?: ReturnType<typeof vi.fn>;
    onRemoveItem?: ReturnType<typeof vi.fn>;
    onMoveItemToGroup?: ReturnType<typeof vi.fn>;
    onCreateGroup?: ReturnType<typeof vi.fn>;
    onRenameGroup?: ReturnType<typeof vi.fn>;
  } = {},
) {
  return render(
    <WorkItemsTable
      items={items}
      total={calculateRabTotal(items)}
      onChangeItem={vi.fn()}
      onRemoveItem={overrides.onRemoveItem ?? vi.fn()}
      onAddItem={vi.fn()}
      onReorderItem={overrides.onReorderItem}
      onMoveItemToGroup={overrides.onMoveItemToGroup}
      onCreateGroup={overrides.onCreateGroup}
      onRenameGroup={overrides.onRenameGroup}
    />,
  );
}

function renderGroupedTable() {
  const handlers = {
    onReorderItem: vi.fn().mockResolvedValue(undefined),
    onRemoveItem: vi.fn(),
    onMoveItemToGroup: vi.fn().mockResolvedValue(undefined),
    onCreateGroup: vi.fn().mockResolvedValue(makeItem("new-group-item")),
    onRenameGroup: vi.fn().mockResolvedValue(undefined),
  };
  const utils = renderTable(groupedItems, handlers);
  return { ...utils, handlers };
}

describe("WorkItemsTable row keyboard shortcuts (C-1)", () => {
  it("Alt+ArrowDown / Alt+ArrowUp reorder the focused row and respect bounds", async () => {
    const user = userEvent.setup();
    const { handlers } = renderGroupedTable();

    screen.getByLabelText("Uraian pekerjaan baris 1").focus();
    await user.keyboard("{Alt>}{ArrowDown}{/Alt}");
    expect(handlers.onReorderItem).toHaveBeenCalledTimes(1);
    expect(handlers.onReorderItem).toHaveBeenCalledWith("item-1", "down");

    const item2Description = screen.getByLabelText("Uraian pekerjaan baris 2");
    item2Description.focus();
    await user.keyboard("{Alt>}{ArrowUp}{/Alt}");
    expect(handlers.onReorderItem).toHaveBeenCalledTimes(2);
    expect(handlers.onReorderItem).toHaveBeenCalledWith("item-2", "up");
  });

  it("Alt+ArrowUp on the first row in its block does not reorder", async () => {
    const user = userEvent.setup();
    const { handlers } = renderGroupedTable();

    screen.getByLabelText("Uraian pekerjaan baris 1").focus();
    await user.keyboard("{Alt>}{ArrowUp}{/Alt}");

    expect(handlers.onReorderItem).not.toHaveBeenCalled();
  });

  it("Alt+M opens the MoveItemToGroup dialog for the focused row", async () => {
    const user = userEvent.setup();
    renderGroupedTable();

    screen.getByLabelText("Uraian pekerjaan baris 2").focus();
    await user.keyboard("{Alt>}m{/Alt}");

    expect(
      await screen.findByRole("heading", { name: "Pindah Kelompok" }),
    ).toBeInTheDocument();
  });

  it("Alt+Delete triggers removal of the focused row", async () => {
    const user = userEvent.setup();
    const { handlers } = renderGroupedTable();

    screen.getByLabelText("Volume baris 2").focus();
    await user.keyboard("{Alt>}{Delete}{/Alt}");

    expect(handlers.onRemoveItem).toHaveBeenCalledTimes(1);
    expect(handlers.onRemoveItem).toHaveBeenCalledWith("item-2");
  });

  it("Shift+F10 opens the row menu with focus inside and Escape restores focus to the row control", async () => {
    const user = userEvent.setup();
    renderGroupedTable();

    const description = screen.getByLabelText("Uraian pekerjaan baris 2");
    description.focus();
    await user.keyboard("{Shift>}{F10}{/Shift}");

    const naikItem = await screen.findByRole("menuitem", { name: /Naik/ });
    expect(naikItem).toBeInTheDocument();
    await waitFor(() => {
      expect(document.activeElement).toBe(naikItem);
    });

    await user.keyboard("{Escape}");

    await waitFor(() => {
      expect(screen.queryByRole("menuitem", { name: /Naik/ })).toBeNull();
    });
    await waitFor(() => {
      expect(document.activeElement).toBe(description);
    });
  });

  it("keeps the row menu trigger out of the Tab flow and documents shortcuts in the caption", () => {
    const { container } = renderGroupedTable();

    const menuButton = screen.getByRole("button", {
      name: "Aksi baris 1: Pondasi batu kali",
    });
    expect(menuButton).toHaveAttribute("tabindex", "-1");

    const caption = container.querySelector("caption");
    expect(caption?.textContent).toContain("Alt+M");
    expect(caption?.textContent).toContain("Shift+F10");
    expect(caption?.textContent).toContain("Alt+Hapus");
  });

  it("description input carries the inline DB maxLength cap", () => {
    renderGroupedTable();

    expect(screen.getByLabelText("Uraian pekerjaan baris 1")).toHaveAttribute(
      "maxlength",
      "2000",
    );
  });
});

describe("WorkItemsTable ARIA row metadata (H-1)", () => {
  it("non-virtualized table exposes colcount/rowcount and sequential rowindices", () => {
    const { container } = renderGroupedTable();
    const table = container.querySelector("table");
    const bodyRows = Array.from(
      container.querySelectorAll("tbody tr"),
    ).filter((row) => !row.hasAttribute("data-virtual-spacer"));

    expect(table).toHaveAttribute("aria-colcount", "7");
    expect(table).toHaveAttribute(
      "aria-rowcount",
      String(bodyRows.length + 1),
    );
    expect(container.querySelector("thead tr")).toHaveAttribute(
      "aria-rowindex",
      "1",
    );
    bodyRows.forEach((row, index) => {
      expect(row).toHaveAttribute("aria-rowindex", String(index + 2));
    });
  });

  it("virtualized table (>60 rows) keeps absolute rowcount/rowindices and spacers stay out of the tree", () => {
    const items = Array.from({ length: 100 }, (_, i) =>
      makeItem(`item-${i + 1}`, { description: `Item ke-${i + 1}` }),
    );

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
      const { container } = renderTable(items);
      const table = container.querySelector("table");

      expect(table).toHaveAttribute("aria-colcount", "7");
      expect(table).toHaveAttribute("aria-rowcount", "101");
      expect(container.querySelector("thead tr")).toHaveAttribute(
        "aria-rowindex",
        "1",
      );

      const spacers = container.querySelectorAll("[data-virtual-spacer]");
      expect(spacers.length).toBeGreaterThan(0);
      spacers.forEach((spacer) => {
        expect(spacer).toHaveAttribute("aria-hidden", "true");
        expect(spacer).not.toHaveAttribute("aria-rowindex");
      });

      const mounted = container.querySelectorAll("tr[data-item-id]");
      expect(mounted.length).toBeGreaterThan(0);
      expect(mounted.length).toBeLessThan(100);
      mounted.forEach((row) => {
        const rowIndex = Number(row.getAttribute("aria-rowindex"));
        expect(rowIndex).toBeGreaterThanOrEqual(2);
        expect(rowIndex).toBeLessThanOrEqual(101);
      });
    } finally {
      Reflect.deleteProperty(HTMLElement.prototype, "clientHeight");
      Reflect.deleteProperty(HTMLElement.prototype, "clientWidth");
    }
  });
});

describe("Group dialogs validation linkage (M-5)", () => {
  it("CreateGroupDialog links its error to the name input and caps length at 250", async () => {
    const user = userEvent.setup();
    render(
      <CreateGroupDialog
        state={{ mode: "group" }}
        onOpenChange={vi.fn()}
        onSubmit={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    const input = screen.getByLabelText("Nama Kelompok");
    expect(input).toHaveAttribute("maxlength", "250");

    await user.click(screen.getByRole("button", { name: "Tambah Kelompok" }));

    const error = await screen.findByText("Nama kelompok wajib diisi.");
    expect(error).toHaveAttribute("id", "create-group-error");
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(input).toHaveAttribute("aria-describedby", "create-group-error");
  });

  it("RenameGroupDialog links its error to the name input", async () => {
    const user = userEvent.setup();
    render(
      <RenameGroupDialog
        state={{
          label: "GRUP A",
          level: "group",
          target: {
            level: "group",
            groupName: "GRUP A",
            subgroupName: null,
            itemGroupName: null,
          },
        }}
        onOpenChange={vi.fn()}
        onSubmit={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Simpan Nama" }));

    const error = await screen.findByText(
      "Nama baru sama dengan nama saat ini.",
    );
    const input = screen.getByLabelText("Nama kelompok baru");
    expect(error).toHaveAttribute("id", "rename-group-error");
    expect(input).toHaveAttribute("aria-describedby", "rename-group-error");
    expect(input).toHaveAttribute("maxlength", "250");
  });

  it("MoveItemToGroupDialog links its error to the radiogroup", async () => {
    const user = userEvent.setup();
    render(
      <MoveItemToGroupDialog
        item={groupedItems[0]}
        options={[
          {
            id: "heading-grup-a",
            label: "GRUP A",
            depth: 0,
            context: {
              groupName: "GRUP A",
              subgroupName: null,
              itemGroupName: null,
              anchorItemId: "item-1",
            },
          },
        ]}
        onOpenChange={vi.fn()}
        onSubmit={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Pindahkan" }));

    const error = await screen.findByText(
      "Pilih kelompok tujuan terlebih dahulu.",
    );
    const radiogroup = screen.getByRole("radiogroup", {
      name: "Kelompok tujuan",
    });
    expect(error).toHaveAttribute("id", "move-group-error");
    expect(radiogroup).toHaveAttribute("aria-describedby", "move-group-error");
    expect(radiogroup).toHaveAttribute("aria-invalid", "true");
  });
});

describe("Group dialog focus return (H-2)", () => {
  it("Create dialog Escape returns focus to the Tambah Kelompok button", async () => {
    const user = userEvent.setup();
    renderGroupedTable();

    const trigger = screen.getByRole("button", { name: "Tambah Kelompok" });
    await user.click(trigger);
    expect(screen.getByLabelText("Nama Kelompok")).toBeInTheDocument();

    await user.keyboard("{Escape}");

    await waitFor(() => {
      expect(screen.queryByLabelText("Nama Kelompok")).toBeNull();
    });
    await waitFor(() => {
      expect(document.activeElement).toBe(trigger);
    });
  });

  it("Rename dialog Cancel returns focus to the heading action button", async () => {
    const user = userEvent.setup();
    renderGroupedTable();

    const headingTrigger = screen.getByRole("button", {
      name: "Aksi lainnya untuk GRUP A",
    });
    await user.click(headingTrigger);
    await user.click(
      await screen.findByRole("menuitem", { name: /Ubah nama/ }),
    );
    expect(screen.getByLabelText("Nama kelompok baru")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Batal" }));

    await waitFor(() => {
      expect(screen.queryByLabelText("Nama kelompok baru")).toBeNull();
    });
    await waitFor(() => {
      expect(document.activeElement).toBe(headingTrigger);
    });
  });

  it("Move dialog Cancel via Alt+M returns focus to the row description input", async () => {
    const user = userEvent.setup();
    renderGroupedTable();

    const description = screen.getByLabelText("Uraian pekerjaan baris 2");
    description.focus();
    await user.keyboard("{Alt>}m{/Alt}");
    expect(
      await screen.findByRole("heading", { name: "Pindah Kelompok" }),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Batal" }));

    await waitFor(() => {
      expect(
        screen.queryByRole("heading", { name: "Pindah Kelompok" }),
      ).toBeNull();
    });
    await waitFor(() => {
      expect(document.activeElement).toBe(description);
    });
  });
});

describe("DocumentHeader inline title editing (M-2)", () => {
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
    await user.click(screen.getByRole("button", { name: /RAB Gedung A/ }));
    return screen.getByLabelText("Judul dokumen RAB");
  }

  it("title input is capped at 200 chars and Enter returns focus to the title button", async () => {
    const user = userEvent.setup();
    const onTitleChange = vi.fn();
    renderHeader(onTitleChange);

    const input = await openTitleEditor(user);
    expect(input).toHaveAttribute("maxlength", "200");

    fireEvent.change(input, { target: { value: "  Judul Baru  " } });
    input.focus();
    await user.keyboard("{Enter}");

    expect(onTitleChange).toHaveBeenCalledTimes(1);
    expect(onTitleChange).toHaveBeenCalledWith("Judul Baru");
    await waitFor(() => {
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: /RAB Gedung A/ }),
      );
    });
  });

  it("Escape cancels without committing and returns focus to the title button", async () => {
    const user = userEvent.setup();
    const onTitleChange = vi.fn();
    renderHeader(onTitleChange);

    const input = await openTitleEditor(user);
    fireEvent.change(input, { target: { value: "Judul Lain" } });
    input.focus();
    await user.keyboard("{Escape}");

    expect(onTitleChange).not.toHaveBeenCalled();
    expect(screen.queryByLabelText("Judul dokumen RAB")).toBeNull();
    await waitFor(() => {
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: /RAB Gedung A/ }),
      );
    });
  });
});

describe("NumberInput invalid draft state (M-4)", () => {
  function renderNumberInput(onChange: (value: number | null) => void) {
    render(<NumberInput value={5} onChange={onChange} ariaLabel="Volume uji" />);
    return screen.getByLabelText("Volume uji");
  }

  it.each(["-5", "-", "1,2,3"])(
    "exposes aria-invalid for the invalid draft %s without calling onChange",
    async (draft) => {
      const user = userEvent.setup();
      const onChange = vi.fn();
      const input = renderNumberInput(onChange);

      await user.click(input);
      fireEvent.change(input, { target: { value: draft } });

      expect(input).toHaveValue(draft);
      expect(input).toHaveAttribute("aria-invalid", "true");
      expect(onChange).not.toHaveBeenCalled();
    },
  );

  it("clears aria-invalid when the draft becomes valid and on blur", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    const input = renderNumberInput(onChange);

    await user.click(input);
    fireEvent.change(input, { target: { value: "-5" } });
    expect(input).toHaveAttribute("aria-invalid", "true");

    fireEvent.change(input, { target: { value: "7" } });
    expect(input).not.toHaveAttribute("aria-invalid");

    fireEvent.change(input, { target: { value: "-5" } });
    expect(input).toHaveAttribute("aria-invalid", "true");

    fireEvent.blur(input);
    expect(input).not.toHaveAttribute("aria-invalid");
    expect(input).toHaveValue("5");
  });
});

describe("UnitSelect focus restoration (M-1)", () => {
  it("Escape closing the unit select returns focus to the row unit button", async () => {
    const user = userEvent.setup();
    renderGroupedTable();

    const unitButton = screen.getByRole("button", {
      name: "Satuan baris 1",
    });
    await user.click(unitButton);
    await screen.findByRole("listbox");

    await user.keyboard("{Escape}");

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Satuan baris 1" }),
      ).toBe(document.activeElement);
    });
  });
});

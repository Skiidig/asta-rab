import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { formatIDRMoney } from "@/lib/format";
import { calculateRabTotal, calculateRabTotals } from "@/lib/rab-calc";
import type {
  AhspAnalysisDetail,
  RabDocumentDetail,
  RabWorkItem,
} from "@/types";

/**
 * W4-4 — AHSP Overhead & Profit and RAB PPN UI controls.
 *
 * The data/auth/router/toast boundaries and heavy dialog primitives are
 * mocked; the real owned UI components render against controlled fixtures.
 */
const mocks = vi.hoisted(() => ({
  useData: vi.fn(),
  useDocumentSaveState: vi.fn(),
  useAuth: vi.fn(),
  useAhspAnalysis: vi.fn(),
  useAhsp: vi.fn(),
  useSetHeaderOverride: vi.fn(),
  routerPush: vi.fn(),
  routerReplace: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  toastInfo: vi.fn(),
  downloadComparisonExcel: vi.fn(),
}));

vi.mock("@/components/providers/data-provider", () => ({
  useData: mocks.useData,
  useDocumentSaveState: mocks.useDocumentSaveState,
}));

vi.mock("@/components/providers/auth-provider", () => ({
  useAuth: mocks.useAuth,
}));

vi.mock("@/hooks/use-ahsp", () => ({
  useAhspAnalysis: mocks.useAhspAnalysis,
  useAhsp: mocks.useAhsp,
}));

vi.mock("@/components/layout/header-override", () => ({
  useSetHeaderOverride: mocks.useSetHeaderOverride,
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: mocks.routerPush,
    replace: mocks.routerReplace,
  }),
}));

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    ...props
  }: {
    href: string;
    children?: React.ReactNode;
  } & React.AnchorHTMLAttributes<HTMLAnchorElement>) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

vi.mock("sonner", () => ({
  toast: {
    success: mocks.toastSuccess,
    error: mocks.toastError,
    info: mocks.toastInfo,
  },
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

vi.mock("@/components/rab/catalog-picker-dialog", () => ({
  CatalogPickerDialog: () => null,
}));

vi.mock("@/components/rab/ahsp-picker-dialog", () => ({
  AhspPickerDialog: () => null,
}));

vi.mock("@/components/rab/duplicate-document-dialog", () => ({
  DuplicateDocumentDialog: () => null,
}));

vi.mock("@/lib/rab-compare-excel", () => ({
  downloadComparisonExcel: mocks.downloadComparisonExcel,
}));

import { AhspEditor } from "@/components/ahsp/ahsp-editor";
import { AhspFormDialog } from "@/components/ahsp/ahsp-form-dialog";
import { CompareDocumentsDialog } from "@/components/rab/compare-documents-dialog";
import { RabSummary } from "@/components/rab/editor/rab-summary";
import { RabEditor } from "@/components/rab/editor/rab-editor";
import { WorkItemsTable } from "@/components/rab/editor/work-items-table";
import { RabDocumentDialog } from "@/components/rab/rab-document-dialog";
import { buildComparisonPpnSummary } from "@/lib/rab-compare";
import type { CompanyProfile } from "@/lib/profile";

const emptyCompanyProfile: CompanyProfile = {
  name: "",
  address: "",
  phone: "",
  email: "",
  currency: "IDR",
};

const items: RabWorkItem[] = [
  {
    id: "item-1",
    description: "Pekerjaan A",
    volume: 2,
    unit: "m2",
    unitPrice: 200,
    groupName: "Grup A",
  },
  {
    id: "item-2",
    description: "Pekerjaan B",
    volume: 1,
    unit: "m2",
    unitPrice: 600,
    groupName: "Grup B",
  },
];

function makeItem(overrides: Partial<RabWorkItem> = {}): RabWorkItem {
  return {
    id: "item-1",
    description: "Pekerjaan A",
    volume: 1,
    unit: "m2",
    unitPrice: 1000,
    groupName: "Grup A",
    ...overrides,
  };
}

function makeDocumentDetail(
  overrides: Partial<RabDocumentDetail> = {},
): RabDocumentDetail {
  const documentItems = overrides.items ?? items;
  return {
    id: "doc-1",
    number: "RAB-2026-1",
    title: "RAB Gedung A",
    projectId: "project-1",
    projectName: "Proyek Uji",
    date: "2026-01-15",
    total: calculateRabTotal(documentItems),
    itemCount: documentItems.length,
    createdAt: "2026-01-01T00:00:00.000Z",
    client: "Klien A",
    location: "Jakarta",
    items: documentItems,
    ...overrides,
  };
}

function makeAnalysis(
  overrides: Partial<AhspAnalysisDetail> = {},
): AhspAnalysisDetail {
  return {
    id: "ahsp-1",
    name: "Pekerjaan Pondasi",
    category: "Pondasi",
    unit: "m3",
    description: "",
    overheadProfitPercent: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    components: [
      {
        id: "comp-1",
        analysisId: "ahsp-1",
        catalogItemId: null,
        resourceName: "Semen",
        resourceCategory: "Material",
        unit: "zak",
        coefficient: 1,
        unitPrice: 1000,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ],
    ...overrides,
  };
}

function makeData(overrides: Record<string, unknown> = {}) {
  return {
    status: "ready",
    error: null,
    projects: [{ id: "project-1", name: "Proyek Uji" }],
    documents: [],
    createDocument: vi.fn(),
    updateDocument: vi.fn().mockResolvedValue(makeDocumentDetail()),
    getDocumentDetail: () => undefined,
    getDocumentItemsStatus: () => "ready",
    getDocumentItemsError: () => null,
    ensureDocumentItems: vi.fn().mockResolvedValue([]),
    ensureDocumentsLoaded: vi.fn().mockResolvedValue(undefined),
    getComparisonSnapshot: vi.fn().mockResolvedValue([undefined, undefined]),
    getExportSnapshot: vi.fn().mockResolvedValue(undefined),
    retryDocumentSave: vi.fn().mockResolvedValue(undefined),
    refresh: vi.fn().mockResolvedValue(undefined),
    addWorkItem: vi.fn().mockResolvedValue(makeItem()),
    updateWorkItem: vi.fn(),
    removeWorkItem: vi.fn().mockResolvedValue(undefined),
    createGroupWithItem: vi.fn().mockResolvedValue(makeItem()),
    renameGroup: vi.fn().mockResolvedValue(undefined),
    moveItemToGroup: vi.fn().mockResolvedValue(undefined),
    reorderItem: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(mocks.useDocumentSaveState).mockReturnValue({ phase: "saved" });
  vi.mocked(mocks.useAuth).mockReturnValue({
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
  vi.mocked(mocks.useData).mockReturnValue(makeData());
});

/* -------------------------------------------------------------------------- */
/*  AHSP                                                                      */
/* -------------------------------------------------------------------------- */

describe("AhspFormDialog overhead & profit", () => {
  it("defaults to 0 and submits a normalized overhead percent", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn().mockResolvedValue(undefined);

    render(
      <AhspFormDialog
        open
        onOpenChange={vi.fn()}
        categories={["Lainnya", "Pondasi"]}
        onSubmit={onSubmit}
      />,
    );

    const overhead = screen.getByLabelText("Overhead & Profit (%)");
    expect(overhead).toHaveValue("0");

    await user.type(screen.getByLabelText("Nama pekerjaan"), "Pondasi Baru");
    await user.clear(overhead);
    await user.type(overhead, "12,5");
    await user.click(screen.getByRole("button", { name: "Simpan Analisis" }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "Pondasi Baru",
        overheadProfitPercent: 12.5,
      }),
    );
  });

  it("prefills the existing analysis overhead value when editing", () => {
    render(
      <AhspFormDialog
        open
        onOpenChange={vi.fn()}
        analysis={makeAnalysis({ overheadProfitPercent: 8.25 })}
        categories={["Lainnya", "Pondasi"]}
        onSubmit={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    expect(screen.getByLabelText("Overhead & Profit (%)")).toHaveValue("8.25");
  });

  it("rejects out-of-range and malformed overhead values inline", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn().mockResolvedValue(undefined);

    render(
      <AhspFormDialog
        open
        onOpenChange={vi.fn()}
        categories={["Lainnya"]}
        onSubmit={onSubmit}
      />,
    );

    await user.type(screen.getByLabelText("Nama pekerjaan"), "Pondasi");
    const overhead = screen.getByLabelText("Overhead & Profit (%)");

    await user.clear(overhead);
    await user.type(overhead, "150");
    await user.click(screen.getByRole("button", { name: "Simpan Analisis" }));
    expect(screen.getByRole("alert")).toHaveTextContent(/0–100/);
    expect(onSubmit).not.toHaveBeenCalled();

    await user.clear(overhead);
    await user.type(overhead, "11,555");
    await user.click(screen.getByRole("button", { name: "Simpan Analisis" }));
    expect(screen.getByRole("alert")).toHaveTextContent(/2 desimal/);
    expect(onSubmit).not.toHaveBeenCalled();
  });
});

describe("AhspEditor overhead breakdown", () => {
  function mockAnalysis(analysis: AhspAnalysisDetail) {
    vi.mocked(mocks.useAhspAnalysis).mockReturnValue({
      analysis,
      status: "ready",
      error: null,
      refresh: vi.fn().mockResolvedValue(undefined),
      updateAnalysis: vi.fn().mockResolvedValue(undefined),
      deleteAnalysis: vi.fn().mockResolvedValue(undefined),
      addComponent: vi.fn().mockResolvedValue(undefined),
      updateComponent: vi.fn().mockResolvedValue(undefined),
      removeComponent: vi.fn().mockResolvedValue(undefined),
    });
  }

  it("shows subtotal, overhead and unit price breakdown when overhead > 0", () => {
    mockAnalysis(makeAnalysis({ overheadProfitPercent: 12.5 }));
    render(<AhspEditor analysisId="ahsp-1" />);

    expect(screen.getByText("Subtotal komponen")).toBeInTheDocument();
    expect(screen.getByText("Overhead & Profit (12,5%)")).toBeInTheDocument();
    // Header summary and breakdown card each label the unit price.
    expect(screen.getAllByText("Harga satuan")).toHaveLength(2);
    expect(screen.getAllByText(formatIDRMoney(1000)).length).toBeGreaterThan(0);
    expect(screen.getAllByText(formatIDRMoney(125)).length).toBeGreaterThan(0);
    expect(screen.getAllByText(formatIDRMoney(1125)).length).toBeGreaterThan(0);
  });

  it("keeps the old single total appearance when overhead is 0", () => {
    mockAnalysis(makeAnalysis({ overheadProfitPercent: 0 }));
    render(<AhspEditor analysisId="ahsp-1" />);

    expect(screen.queryByText("Subtotal komponen")).toBeNull();
    expect(screen.queryByText(/Overhead & Profit/)).toBeNull();
    // Header "Harga satuan" still exists, but the breakdown card is absent.
    expect(screen.getAllByText("Harga satuan")).toHaveLength(1);
    expect(screen.getAllByText(formatIDRMoney(1000)).length).toBeGreaterThan(0);
  });
});

/* -------------------------------------------------------------------------- */
/*  RAB document metadata dialog PPN controls                                 */
/* -------------------------------------------------------------------------- */

describe("RabDocumentDialog PPN controls", () => {
  it("defaults PPN off with rate 11 when creating a document", async () => {
    const user = userEvent.setup();
    const createDocument = vi.fn().mockResolvedValue(
      makeDocumentDetail({ id: "doc-new", number: "RAB-2026-2" }),
    );
    vi.mocked(mocks.useData).mockReturnValue(
      makeData({ createDocument, updateDocument: vi.fn() }),
    );

    render(<RabDocumentDialog open onOpenChange={vi.fn()} />);

    const enabled = screen.getByLabelText("Aktifkan PPN");
    const rate = screen.getByLabelText("Tarif PPN (%)");
    expect(enabled).not.toBeChecked();
    expect(rate).toHaveValue("11");
    expect(rate).toBeDisabled();

    await user.type(screen.getByLabelText("Judul dokumen"), "RAB Baru");
    await user.click(screen.getByRole("button", { name: "Buat Dokumen" }));

    await waitFor(() => expect(createDocument).toHaveBeenCalledTimes(1));
    expect(createDocument).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "RAB Baru",
        ppnEnabled: false,
        ppnRate: 11,
      }),
    );
  });

  it("toggles PPN and submits enabled with a decimal rate when editing", async () => {
    const user = userEvent.setup();
    const updateDocument = vi
      .fn()
      .mockResolvedValue(makeDocumentDetail({ ppnEnabled: true, ppnRate: 11.5 }));
    vi.mocked(mocks.useData).mockReturnValue(
      makeData({ updateDocument, createDocument: vi.fn() }),
    );
    const onOpenChange = vi.fn();

    render(
      <RabDocumentDialog
        open
        onOpenChange={onOpenChange}
        document={
          makeDocumentDetail({
            ppnEnabled: true,
            ppnRate: 12,
          }) as never
        }
      />,
    );

    const enabled = screen.getByLabelText("Aktifkan PPN");
    const rate = screen.getByLabelText("Tarif PPN (%)");
    expect(enabled).toBeChecked();
    expect(rate).toHaveValue("12");
    expect(rate).toBeEnabled();

    await user.click(enabled);
    expect(enabled).not.toBeChecked();
    expect(rate).toBeDisabled();
    await user.click(enabled);
    expect(enabled).toBeChecked();
    expect(rate).toBeEnabled();

    await user.clear(rate);
    await user.type(rate, "11,5");
    await user.click(screen.getByRole("button", { name: "Simpan Perubahan" }));

    await waitFor(() => expect(updateDocument).toHaveBeenCalledTimes(1));
    expect(updateDocument).toHaveBeenCalledWith(
      "doc-1",
      expect.objectContaining({
        ppnEnabled: true,
        ppnRate: 11.5,
      }),
    );
    expect(mocks.toastSuccess).toHaveBeenCalledWith(
      "Dokumen RAB diperbarui",
      expect.objectContaining({}),
    );
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("blocks invalid PPN rates and keeps the dialog open", async () => {
    const user = userEvent.setup();
    const updateDocument = vi.fn().mockResolvedValue(makeDocumentDetail());
    vi.mocked(mocks.useData).mockReturnValue(
      makeData({ updateDocument, createDocument: vi.fn() }),
    );
    const onOpenChange = vi.fn();

    render(
      <RabDocumentDialog
        open
        onOpenChange={onOpenChange}
        document={makeDocumentDetail({ ppnEnabled: true, ppnRate: 11 }) as never}
      />,
    );

    const rate = screen.getByLabelText("Tarif PPN (%)");
    await user.clear(rate);
    await user.type(rate, "101");
    await user.click(screen.getByRole("button", { name: "Simpan Perubahan" }));

    expect(screen.getByRole("alert")).toHaveTextContent(/0–100/);
    expect(updateDocument).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();

    await user.clear(rate);
    await user.type(rate, "11,555");
    await user.click(screen.getByRole("button", { name: "Simpan Perubahan" }));
    expect(screen.getByRole("alert")).toHaveTextContent(/2 desimal/);
    expect(updateDocument).not.toHaveBeenCalled();
  });
});

/* -------------------------------------------------------------------------- */
/*  WorkItemsTable & RabSummary footers                                       */
/* -------------------------------------------------------------------------- */

describe("WorkItemsTable PPN footer", () => {
  it("keeps the single Grand Total row when PPN is disabled", () => {
    const total = calculateRabTotal(items);
    const { container } = render(
      <WorkItemsTable
        items={items}
        total={total}
        onChangeItem={vi.fn()}
        onRemoveItem={vi.fn()}
        onAddItem={vi.fn()}
      />,
    );

    const tfoot = container.querySelector("tfoot");
    expect(tfoot).not.toBeNull();
    const rows = within(tfoot as HTMLElement).getAllByRole("row");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveTextContent("Grand Total");
    expect(rows[0]).toHaveTextContent(formatIDRMoney(total));
    expect(within(tfoot as HTMLElement).queryByText("Subtotal")).toBeNull();
    expect(within(tfoot as HTMLElement).queryByText(/PPN/)).toBeNull();
  });

  it("renders Subtotal, PPN, and Grand Total rows when PPN is enabled", () => {
    const total = calculateRabTotal(items);
    const { container } = render(
      <WorkItemsTable
        items={items}
        total={total}
        ppnEnabled
        ppnRate={11}
        onChangeItem={vi.fn()}
        onRemoveItem={vi.fn()}
        onAddItem={vi.fn()}
      />,
    );

    const tfoot = container.querySelector("tfoot") as HTMLElement;
    const rows = within(tfoot).getAllByRole("row");
    expect(rows).toHaveLength(3);
    expect(rows[0]).toHaveTextContent("Subtotal");
    expect(rows[0]).toHaveTextContent(formatIDRMoney(1000));
    expect(rows[1]).toHaveTextContent("PPN (11%)");
    expect(rows[1]).toHaveTextContent(formatIDRMoney(110));
    expect(rows[2]).toHaveTextContent("Grand Total");
    expect(rows[2]).toHaveTextContent(formatIDRMoney(1110));
  });
});

describe("RabSummary PPN footer and inline control", () => {
  it("keeps the existing single Total footer when PPN is disabled", () => {
    const total = calculateRabTotal(items);
    const { container } = render(
      <RabSummary items={items} total={total} />,
    );

    const tfoot = container.querySelector("tfoot") as HTMLElement;
    const rows = within(tfoot).getAllByRole("row");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveTextContent("Total");
    expect(rows[0]).toHaveTextContent(formatIDRMoney(total));
    expect(within(tfoot).queryByText("Grand Total")).toBeNull();
    expect(within(tfoot).queryByText(/PPN/)).toBeNull();
    expect(screen.queryByLabelText("Aktifkan PPN")).toBeNull();
  });

  it("shows the PPN breakdown and keeps group percentages against the subtotal", () => {
    const { container } = render(
      <RabSummary
        items={items}
        total={calculateRabTotal(items)}
        ppnEnabled
        ppnRate={11.5}
      />,
    );

    const tfoot = container.querySelector("tfoot") as HTMLElement;
    const rows = within(tfoot).getAllByRole("row");
    expect(rows).toHaveLength(3);
    expect(rows[0]).toHaveTextContent("Subtotal");
    expect(rows[0]).toHaveTextContent(formatIDRMoney(1000));
    expect(rows[1]).toHaveTextContent("PPN (11,5%)");
    expect(rows[1]).toHaveTextContent(formatIDRMoney(115));
    expect(rows[2]).toHaveTextContent("Grand Total");
    expect(rows[2]).toHaveTextContent(formatIDRMoney(1115));

    const bodyRows = Array.from(container.querySelectorAll("tbody tr"));
    expect(bodyRows[0]).toHaveTextContent("40,00%");
    expect(bodyRows[1]).toHaveTextContent("60,00%");
  });

  it("calls onPpnChange with normalized config and disables controls while saving", async () => {
    const user = userEvent.setup();
    let resolveSave!: () => void;
    const onPpnChange = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSave = resolve;
        }),
    );

    render(
      <RabSummary
        items={items}
        total={calculateRabTotal(items)}
        ppnEnabled={false}
        ppnRate={11}
        onPpnChange={onPpnChange}
      />,
    );

    const enabled = screen.getByLabelText("Aktifkan PPN");
    const rate = screen.getByLabelText("Tarif PPN (%)");
    expect(enabled).not.toBeChecked();
    expect(rate).toBeDisabled();

    await user.click(enabled);
    await user.clear(rate);
    await user.type(rate, "11,5");
    const saveButton = screen.getByRole("button", { name: "Simpan PPN" });
    await user.click(saveButton);

    expect(onPpnChange).toHaveBeenCalledTimes(1);
    expect(onPpnChange).toHaveBeenCalledWith({
      ppnEnabled: true,
      ppnRate: 11.5,
    });
    expect(saveButton).toBeDisabled();
    expect(saveButton).toHaveTextContent("Menyimpan…");
    expect(enabled).toBeDisabled();
    expect(rate).toBeDisabled();
    expect(mocks.toastSuccess).not.toHaveBeenCalled();

    await act(async () => {
      resolveSave();
    });
    await waitFor(() => expect(saveButton).toBeEnabled());
    expect(saveButton).toHaveTextContent("Simpan PPN");
  });

  it("rejects invalid inline PPN rates without calling onPpnChange", async () => {
    const user = userEvent.setup();
    const onPpnChange = vi.fn().mockResolvedValue(undefined);

    render(
      <RabSummary
        items={items}
        total={calculateRabTotal(items)}
        ppnEnabled
        ppnRate={11}
        onPpnChange={onPpnChange}
      />,
    );

    const rate = screen.getByLabelText("Tarif PPN (%)");
    await user.clear(rate);
    await user.type(rate, "105");
    await user.click(screen.getByRole("button", { name: "Simpan PPN" }));

    expect(screen.getByRole("alert")).toHaveTextContent(/0–100/);
    expect(onPpnChange).not.toHaveBeenCalled();
    expect(rate).toHaveValue("105");
  });

  it("keeps values and shows an inline error when onPpnChange rejects", async () => {
    const user = userEvent.setup();
    const onPpnChange = vi
      .fn()
      .mockRejectedValue(new Error("Koneksi terputus"));

    render(
      <RabSummary
        items={items}
        total={calculateRabTotal(items)}
        ppnEnabled
        ppnRate={11}
        onPpnChange={onPpnChange}
      />,
    );

    const enabled = screen.getByLabelText("Aktifkan PPN");
    const rate = screen.getByLabelText("Tarif PPN (%)");
    await user.click(screen.getByRole("button", { name: "Simpan PPN" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Koneksi terputus",
    );
    expect(onPpnChange).toHaveBeenCalledWith({
      ppnEnabled: true,
      ppnRate: 11,
    });
    expect(enabled).toBeChecked();
    expect(rate).toHaveValue("11");
    expect(screen.getByRole("button", { name: "Simpan PPN" })).toBeEnabled();
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
  });
});

describe("RabEditor PPN integration", () => {
  it("computes totals from document PPN and saves PPN changes through updateDocument", async () => {
    const user = userEvent.setup();
    const doc = makeDocumentDetail({ ppnEnabled: true, ppnRate: 11 });
    const updateDocument = vi
      .fn()
      .mockResolvedValue({ ...doc, ppnRate: 12 });
    vi.mocked(mocks.useData).mockReturnValue(
      makeData({
        getDocumentDetail: () => doc,
        updateDocument,
      }),
    );

    render(<RabEditor documentId="doc-1" />);

    expect(screen.getAllByText("PPN (11%)").length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText(formatIDRMoney(1110)).length).toBeGreaterThanOrEqual(2);

    const summaryRate = screen.getByLabelText("Tarif PPN (%)");
    await user.clear(summaryRate);
    await user.type(summaryRate, "12");
    await user.click(screen.getByRole("button", { name: "Simpan PPN" }));

    await waitFor(() => expect(updateDocument).toHaveBeenCalledTimes(1));
    expect(updateDocument).toHaveBeenCalledWith("doc-1", {
      ppnEnabled: true,
      ppnRate: 12,
    });
    expect(mocks.toastSuccess).toHaveBeenCalledWith(
      "Pengaturan PPN diperbarui",
      expect.objectContaining({}),
    );
  });
});

/* -------------------------------------------------------------------------- */
/*  Compare dialog PPN summary and export                                     */
/* -------------------------------------------------------------------------- */

function compareDetail(
  id: string,
  title: string,
  itemPrice: number,
  ppn: { ppnEnabled?: boolean; ppnRate?: number } = {},
): RabDocumentDetail {
  const item = makeItem({ id: `${id}-item`, unitPrice: itemPrice });
  return makeDocumentDetail({
    id,
    title,
    number: `RAB-${id}`,
    items: [item],
    ppnEnabled: ppn.ppnEnabled,
    ppnRate: ppn.ppnRate,
  });
}

function installCompareData(
  baseline: RabDocumentDetail,
  comparison: RabDocumentDetail,
) {
  const byId = new Map<string, RabDocumentDetail>([
    [baseline.id, baseline],
    [comparison.id, comparison],
  ]);
  vi.mocked(mocks.useData).mockReturnValue(
    makeData({
      documents: [
        {
          id: baseline.id,
          projectId: baseline.projectId,
          title: baseline.title,
          number: baseline.number,
          ppnEnabled: baseline.ppnEnabled,
          ppnRate: baseline.ppnRate,
        },
        {
          id: comparison.id,
          projectId: comparison.projectId,
          title: comparison.title,
          number: comparison.number,
          ppnEnabled: comparison.ppnEnabled,
          ppnRate: comparison.ppnRate,
        },
      ],
      getDocumentDetail: (id: string) => byId.get(id),
      getComparisonSnapshot: vi.fn().mockResolvedValue([baseline, comparison]),
    }),
  );
}

describe("CompareDocumentsDialog PPN summary", () => {
  beforeEach(() => {
    mocks.downloadComparisonExcel.mockResolvedValue("comparison.xlsx");
  });

  it("shows the PPN note, keeps group subtotal values, and passes ppn on export", async () => {
    const user = userEvent.setup();
    const baseline = compareDetail("doc-1", "RAB Acuan", 1000, {
      ppnEnabled: true,
      ppnRate: 11,
    });
    const comparison = compareDetail("doc-2", "RAB Pembanding", 2000, {
      ppnEnabled: false,
    });
    installCompareData(baseline, comparison);

    render(
      <CompareDocumentsDialog
        document={baseline}
        onOpenChange={vi.fn()}
      />,
    );

    const expectedPpn = buildComparisonPpnSummary(baseline, comparison);
    const note = await screen.findByRole("note");
    expect(note).toHaveTextContent(expectedPpn.note ?? "");
    expect(screen.getByText("Subtotal anggaran (pra-PPN)")).toBeInTheDocument();

    const groupRow = screen.getByText("Grup A").closest("tr");
    expect(groupRow).not.toBeNull();
    expect(groupRow).toHaveTextContent(formatIDRMoney(1000));
    expect(groupRow).toHaveTextContent(formatIDRMoney(2000));

    await user.click(screen.getByRole("button", { name: "Ekspor Excel" }));
    await waitFor(() =>
      expect(mocks.downloadComparisonExcel).toHaveBeenCalledTimes(1),
    );
    const input = mocks.downloadComparisonExcel.mock.calls[0][0];
    expect(input.ppn).toBeDefined();
    expect(input.ppn.anyEnabled).toBe(true);
    expect(input.ppn.baseline.ppnAmount).toBe(110);
    expect(input.ppn.baseline.grandTotal).toBe(1110);
    expect(input.result.baselineTotal).toBe(1000);
    expect(input.result.comparisonTotal).toBe(2000);
  });

  it("renders unchanged UI and omits ppn from export when both documents are PPN-free", async () => {
    const user = userEvent.setup();
    const baseline = compareDetail("doc-1", "RAB Acuan", 1000);
    const comparison = compareDetail("doc-2", "RAB Pembanding", 2000);
    installCompareData(baseline, comparison);

    render(
      <CompareDocumentsDialog
        document={baseline}
        onOpenChange={vi.fn()}
      />,
    );

    expect(await screen.findByText("Total anggaran")).toBeInTheDocument();
    expect(screen.queryByRole("note")).toBeNull();
    expect(screen.queryByText(/pra-PPN/i)).toBeNull();

    const groupRow = screen.getByText("Grup A").closest("tr");
    expect(groupRow).not.toBeNull();
    expect(groupRow).toHaveTextContent(formatIDRMoney(1000));
    expect(groupRow).toHaveTextContent(formatIDRMoney(2000));

    await user.click(screen.getByRole("button", { name: "Ekspor Excel" }));
    await waitFor(() =>
      expect(mocks.downloadComparisonExcel).toHaveBeenCalledTimes(1),
    );
    const input = mocks.downloadComparisonExcel.mock.calls[0][0];
    expect(Object.prototype.hasOwnProperty.call(input, "ppn")).toBe(false);
    expect(input.result.baselineTotal).toBe(1000);
    expect(input.result.comparisonTotal).toBe(2000);
  });
});

describe("RabSummary/WorkItemsTable exact totals (adversarial review)", () => {
  it("uses precomputed exact totals instead of re-deriving PPN from a rounded subtotal number", () => {
    const boundaryItems: RabWorkItem[] = [
      {
        id: "edge-a",
        description: "Item presisi",
        volume: 1,
        unit: "m2",
        unitPrice: 208675407.49,
        groupName: "Grup Presisi",
      },
      {
        id: "edge-b",
        description: "Item mikro",
        volume: 0.000001,
        unit: "m2",
        unitPrice: 9999.99,
        groupName: "Grup Presisi",
      },
    ];
    const totals = calculateRabTotals(boundaryItems, {
      ppnEnabled: true,
      ppnRate: 11,
    });
    expect(totals.ppnAmount).toBe(22954294.82);
    expect(totals.grandTotal).toBe(231629702.32);

    const summary = render(
      <RabSummary
        items={boundaryItems}
        total={totals.subtotal}
        totals={totals}
        ppnEnabled
        ppnRate={11}
      />,
    );
    let rows = within(
      summary.container.querySelector("tfoot") as HTMLElement,
    ).getAllByRole("row");
    expect(rows[1]).toHaveTextContent(formatIDRMoney(totals.ppnAmount));
    expect(rows[2]).toHaveTextContent(formatIDRMoney(totals.grandTotal));
    summary.unmount();

    const table = render(
      <WorkItemsTable
        items={boundaryItems}
        total={totals.subtotal}
        totals={totals}
        ppnEnabled
        ppnRate={11}
        onChangeItem={vi.fn()}
        onRemoveItem={vi.fn()}
        onAddItem={vi.fn()}
      />,
    );
    rows = within(
      table.container.querySelector("tfoot") as HTMLElement,
    ).getAllByRole("row");
    expect(rows[1]).toHaveTextContent(formatIDRMoney(totals.ppnAmount));
    expect(rows[2]).toHaveTextContent(formatIDRMoney(totals.grandTotal));
  });
});

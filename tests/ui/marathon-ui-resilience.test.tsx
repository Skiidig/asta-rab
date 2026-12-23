import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { RabSummary } from "@/components/rab/editor/rab-summary";
import { calculateRabTotal } from "@/lib/rab-calc";
import type { RabWorkItem } from "@/types";

const items: RabWorkItem[] = [
  { id: "a", description: "Pembersihan", volume: 1, unit: "ls", unitPrice: 400 },
  { id: "b", description: "Galian", volume: 1, unit: "m3", unitPrice: 600 },
];

describe("Wave 5 UI resilience", () => {
  it("RabSummary inline PPN controls resync when document PPN props change", async () => {
    const onPpnChange = vi.fn().mockResolvedValue(undefined);
    const { rerender } = render(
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
    expect(rate).toHaveValue("11");

    rerender(
      <RabSummary
        items={items}
        total={calculateRabTotal(items)}
        ppnEnabled
        ppnRate={12.5}
        onPpnChange={onPpnChange}
      />,
    );

    await waitFor(() => expect(screen.getByLabelText("Aktifkan PPN")).toBeChecked());
    expect(screen.getByLabelText("Tarif PPN (%)")).toHaveValue("12.5");

    // Switching documents/config again updates the controls instead of
    // keeping a stale draft from the previous document.
    rerender(
      <RabSummary
        items={items}
        total={calculateRabTotal(items)}
        ppnEnabled={false}
        ppnRate={11}
        onPpnChange={onPpnChange}
      />,
    );
    await waitFor(() => expect(screen.getByLabelText("Aktifkan PPN")).not.toBeChecked());
    expect(screen.getByLabelText("Tarif PPN (%)")).toHaveValue("11");
  });

  it("RabSummary does not clobber an in-progress PPN draft on unrelated list rerenders", async () => {
    const user = userEvent.setup();
    const onPpnChange = vi.fn().mockResolvedValue(undefined);
    const { rerender } = render(
      <RabSummary
        items={items}
        total={calculateRabTotal(items)}
        ppnEnabled={false}
        ppnRate={11}
        onPpnChange={onPpnChange}
      />,
    );

    const toggle = screen.getByLabelText("Aktifkan PPN");
    const rate = screen.getByLabelText("Tarif PPN (%)");
    await user.click(toggle);
    await user.clear(rate);
    await user.type(rate, "12,5");

    // Same PPN props, new items array reference (e.g. a sibling edit).
    rerender(
      <RabSummary
        items={[{ ...items[0], volume: 2 }, items[1]]}
        total={calculateRabTotal([{ ...items[0], volume: 2 }, items[1]])}
        ppnEnabled={false}
        ppnRate={11}
        onPpnChange={onPpnChange}
      />,
    );

    expect(screen.getByLabelText("Aktifkan PPN")).toBeChecked();
    expect(screen.getByLabelText("Tarif PPN (%)")).toHaveValue("12,5");

    await act(async () => {
      await user.click(screen.getByRole("button", { name: "Simpan PPN" }));
    });
    expect(onPpnChange).toHaveBeenCalledWith({ ppnEnabled: true, ppnRate: 12.5 });
  });
});

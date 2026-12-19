import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  signOut: vi.fn(),
}));

vi.mock("@/lib/supabase/client", () => ({
  getSupabaseClient: () => ({
    auth: {
      onAuthStateChange: () => ({
        data: { subscription: { unsubscribe: vi.fn() } },
      }),
      getSession: async () => ({ data: { session: null }, error: null }),
      signOut: mocks.signOut,
      signInWithPassword: vi.fn(),
      signUp: vi.fn(),
      updateUser: vi.fn(),
    },
  }),
}));

import { AuthProvider, useAuth } from "@/components/providers/auth-provider";
import {
  clearSessionCaches,
  registerSessionCacheReset,
} from "@/lib/session-caches";

function SignOutButton() {
  const { signOut } = useAuth();
  return (
    <button type="button" onClick={() => void signOut()}>
      Keluar
    </button>
  );
}

afterEach(() => {
  vi.clearAllMocks();
  act(() => {
    clearSessionCaches();
  });
});

it("AuthProvider.signOut clears registered session caches right after auth sign-out", async () => {
  const reset = vi.fn();
  const unregister = registerSessionCacheReset(reset);
  mocks.signOut.mockResolvedValue({ error: null });
  const user = userEvent.setup();

  render(
    <AuthProvider>
      <SignOutButton />
    </AuthProvider>,
  );

  await user.click(screen.getByRole("button", { name: "Keluar" }));
  await vi.waitFor(() => expect(reset).toHaveBeenCalledTimes(1));
  expect(mocks.signOut).toHaveBeenCalledTimes(1);
  unregister();
});

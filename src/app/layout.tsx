import type { Metadata, Viewport } from "next";
import { Geist, Geist_Mono } from "next/font/google";

import { AuthProvider } from "@/components/providers/auth-provider";
import { ThemeProvider } from "@/components/providers/theme-provider";
import { Toaster } from "@/components/ui/sonner";
import "./globals.css";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: {
    default: "RAB Mini",
    template: "%s · RAB Mini",
  },
  description:
    "RAB Mini membantu kontraktor dan arsitek menyusun Rencana Anggaran Biaya proyek secara cepat dan rapi.",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
};

/**
 * Terapkan tema sebelum paint agar tidak ada kilatan tema salah. Nilai
 * `data-theme` juga dibaca CSS logo varian terang/gelap.
 */
const themeInitScript = `(function(){try{var k="rab-theme";var m=localStorage.getItem(k);if(m!=="light"&&m!=="dark"&&m!=="system"){m="system";}var d=m==="dark"||(m==="system"&&window.matchMedia("(prefers-color-scheme: dark)").matches);var r=document.documentElement;r.dataset.theme=d?"dark":"light";r.dataset.themeMode=m;r.style.colorScheme=d?"dark":"light";}catch(e){}})();`;

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html
      lang="id"
      suppressHydrationWarning
      className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}
    >
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeInitScript }} />
      </head>
      <body className="min-h-full">
        <noscript>
          <p className="p-6 text-sm text-foreground">
            Aplikasi RAB Mini memerlukan JavaScript. Aktifkan JavaScript di
            browser Anda untuk melanjutkan.
          </p>
        </noscript>
        <ThemeProvider>
          <AuthProvider>{children}</AuthProvider>
          <Toaster />
        </ThemeProvider>
      </body>
    </html>
  );
}

import type { Metadata } from "next";
import type { ReactNode } from "react";

import "@fontsource-variable/manrope";
import "@fontsource/ibm-plex-mono/500.css";
import "@fontsource/ibm-plex-mono/600.css";

import { CccProvider } from "../src/ccc/ccc-provider.tsx";
import { AnalyticsConsent } from "../src/privacy/analytics-consent.tsx";

import "./globals.css";

export const metadata: Metadata = {
  title: {
    default: "CKAutomata | Nervos DAO Harvest",
    template: "%s | CKAutomata",
  },
  description: "Automate Nervos DAO compensation harvesting on CKB Testnet with CKAutomata.",
  applicationName: "CKAutomata",
  icons: { icon: "/automata-mark.svg" },
};

export default function RootLayout({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <html lang="en">
      <body>
        <div className="app-viewport">
          <CccProvider>{children}</CccProvider>
        </div>
        <AnalyticsConsent />
      </body>
    </html>
  );
}

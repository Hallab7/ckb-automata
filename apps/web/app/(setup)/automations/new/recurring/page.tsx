import { Suspense } from "react";

import { LoadingShell } from "../../../../../src/scaffold/loading-shell.tsx";

import { RecurringSetup } from "../../../../../src/setup/recurring-setup.tsx";

export default function NewRecurringAutomationPage() {
  return (
    <Suspense fallback={<LoadingShell layout="setup" />}>
      <RecurringSetup />
    </Suspense>
  );
}

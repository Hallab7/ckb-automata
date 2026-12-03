import { Suspense } from "react";

import { LoadingShell } from "../../../../../src/scaffold/loading-shell.tsx";

import { DaoHarvestSetup } from "../../../../../src/setup/dao-harvest-setup.tsx";

export default function NewDaoHarvestAutomationPage() {
  return (
    <Suspense fallback={<LoadingShell layout="setup" />}>
      <DaoHarvestSetup />
    </Suspense>
  );
}

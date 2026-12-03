import { Suspense } from "react";

import { LoadingShell } from "../scaffold/loading-shell.tsx";

import { SetupStepper } from "./setup-stepper.tsx";
import type { SetupTemplateId } from "./setup-flow.ts";

export function AutomationSetup({ template }: Readonly<{ template: SetupTemplateId }>) {
  return (
    <Suspense fallback={<LoadingShell layout="setup" />}>
      <SetupStepper template={template} />
    </Suspense>
  );
}

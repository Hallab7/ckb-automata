import { CalendarClock, Clock3, Landmark, Repeat2, ShieldCheck, WalletCards } from "lucide-react";
import Image from "next/image";
import Link from "next/link";

import { browserWebEnvironment } from "../src/environment.ts";

const harvestSteps = [
  {
    icon: WalletCards,
    title: "Approve your plan",
    description:
      "Choose where compensation goes and how many harvests to run. Review the terms in your wallet.",
  },
  {
    icon: Clock3,
    title: "Wait for DAO maturity",
    description:
      "An approved executor prepares the withdrawal. Your position follows the usual Nervos DAO waiting period.",
  },
  {
    icon: Repeat2,
    title: "Collect and redeposit",
    description:
      "Your compensation goes to your chosen address while the original CKB amount returns to Nervos DAO.",
  },
] as const;

export default function HomePage() {
  let setupEnabled = false;
  try {
    setupEnabled = browserWebEnvironment().daoHarvestV3SetupEnabled;
  } catch {
    // The public introduction remains available when the workspace is unconfigured.
  }

  return (
    <div className="harvest-home">
      <a className="app-skip-link" href="#main-content">
        Skip to main content
      </a>
      <header className="harvest-home__nav harvest-home__container">
        <Link className="harvest-home__brand" href="/">
          <Image alt="" height={34} src="/automata-mark.svg" width={34} />
          CKAutomata
        </Link>
        <nav aria-label="Primary">
          <Link href="/how-it-works">How it works</Link>
          <Link href="/automations">Dashboard</Link>
        </nav>
      </header>

      <main id="main-content" tabIndex={-1}>
        <section
          className="harvest-home__hero harvest-home__container"
          aria-labelledby="harvest-home-title"
        >
          <div className="harvest-home__intro">
            <span className="harvest-home__network">CKB Testnet</span>
            <h1 id="harvest-home-title">
              Automate your <em>Nervos DAO</em> harvests.
            </h1>
            <p>
              Collect earned DAO compensation at an address you choose. Your original CKB amount
              goes back into Nervos DAO after each harvest.
            </p>
            <div className="harvest-home__actions">
              <Link
                className="harvest-home__button harvest-home__button--primary"
                href={setupEnabled ? "/automations/new/dao-harvest-v3" : "/automations"}
              >
                {setupEnabled ? "Set up a testnet harvest" : "Explore harvests"}
              </Link>
            </div>
            <p className="harvest-home__assurance">
              <ShieldCheck aria-hidden="true" size={19} /> Your wallet approves the plan and retains
              an exit path.
            </p>
          </div>

          <div className="harvest-home__visual">
            <div className="harvest-home__orbit" aria-hidden="true">
              <span className="harvest-home__orbit-center">
                <Landmark size={54} strokeWidth={1.25} />
              </span>
              <span className="harvest-home__orbit-node harvest-home__orbit-node--payout">
                <WalletCards size={21} />
              </span>
              <span className="harvest-home__orbit-node harvest-home__orbit-node--return">
                <Repeat2 size={21} />
              </span>
            </div>
            <dl className="harvest-home__flow-key">
              <div>
                <dt>
                  <WalletCards aria-hidden="true" size={16} /> Compensation
                </dt>
                <dd>To your chosen address</dd>
              </div>
              <div>
                <dt>
                  <Repeat2 aria-hidden="true" size={16} /> Original deposit
                </dt>
                <dd>Back into Nervos DAO</dd>
              </div>
            </dl>
          </div>
        </section>

        <section className="harvest-home__cycle" aria-labelledby="harvest-cycle">
          <div className="harvest-home__container">
            <h2 id="harvest-cycle">How a harvest works</h2>
            <ol className="harvest-home__steps">
              {harvestSteps.map(({ icon: Icon, title, description }) => (
                <li key={title}>
                  <span className="harvest-home__step-icon">
                    <Icon aria-hidden="true" size={22} />
                  </span>
                  <h3>{title}</h3>
                  <p>{description}</p>
                </li>
              ))}
            </ol>
          </div>
        </section>

        <section
          aria-labelledby="harvest-home-payments"
          className="harvest-home__payments harvest-home__container"
        >
          <div>
            <h2 id="harvest-home-payments">Other automations</h2>
            <p>Send CKB once at a time you choose or set up a fixed series of payments.</p>
          </div>
          <div className="harvest-home__actions">
            <Link className="harvest-home__button" href="/automations/new/deadline">
              <CalendarClock aria-hidden="true" size={18} /> Scheduled payment
            </Link>
            <Link className="harvest-home__button" href="/automations/new/recurring">
              <Repeat2 aria-hidden="true" size={18} /> Recurring payments
            </Link>
          </div>
        </section>
      </main>
      <footer className="harvest-home__footer harvest-home__container">
        <span>CKAutomata · CKB Testnet</span>
        <Link href="/limitations">Privacy &amp; limitations</Link>
      </footer>
    </div>
  );
}

import { useEffect, useState, type ReactNode } from "react";
import type { OnboardingStatus } from "./api";
import type { Toast } from "./bits";
import { ConnectorsSection } from "./Connectors";
import { SlackSection } from "./Slack";
import { EnvironmentSection, HarnessesSection, ModulesSection, ProjectsSection, WorkflowSection, WorkflowTemplateSection } from "./sections";

/**
 * First-run setup: the steps of GET /api/onboarding, one at a time, each
 * with the part of Settings that completes it. Shown instead of an empty
 * board until the essentials are in place; it can be skipped (the server
 * remembers) and resumed from Settings or the board.
 */

const STEP_INTRO: Record<string, string> = {
  harness: "The swarm runs its agents through an agent CLI installed on this machine. Check that one was found.",
  tracker: "Agents read and update issues through a connector to your tracker. Add one — a preset is the quickest start — and enable it.",
  codeHost: "Agents read and open pull requests through a connector to your code host. Add one and enable it.",
  test: "Test each connector: it connects to the server, lists its real tools and checks the capability map against them.",
  project: "Add the first repository the swarm should work in, and where its checkout is on this machine.",
  identity: "Tell the swarm who you are on the tracker and the code host, so it can find your issues and your pull requests.",
  workflow: "The lifecycle a work item goes through. Choose how much of it you want: from analyse, implement and open the pull request, to gates, internal review, tests and a metrics check. It can be changed at any time.",
  statusMap: "As a feature moves through its stages, its issue is moved on the tracker. Check that each status name exists in your tracker.",
  modules: "Optional features. All are off to begin with; switch on what you want, or leave this for later.",
  slack: "Optional: the swarm in a Slack direct message — it tells you when something needs you and takes approvals and answers there. Create the app, paste its two tokens, say who you are, test it and switch it on. Skip this step if you do not use Slack; it is under Settings → Slack later.",
};

function stepBody(id: string, p: { onToast: Toast; onChanged: () => void }): ReactNode {
  switch (id) {
    case "harness":
      return <HarnessesSection {...p} embedded />;
    case "tracker":
      return <ConnectorsSection {...p} embedded kinds={["tracker"]} />;
    case "codeHost":
      return <ConnectorsSection {...p} embedded kinds={["codehost"]} />;
    case "test":
      return <ConnectorsSection {...p} embedded />;
    case "project":
      return <ProjectsSection {...p} embedded />;
    case "identity":
      return <EnvironmentSection {...p} embedded />;
    case "workflow":
      return <WorkflowTemplateSection {...p} />;
    case "statusMap":
      return <WorkflowSection {...p} embedded />;
    case "modules":
      return <ModulesSection {...p} embedded />;
    case "slack":
      return <SlackSection {...p} embedded />;
    default:
      return null;
  }
}

export function Onboarding({ status, onToast, onChanged, onSkip, onFinish, productName }: { status: OnboardingStatus; onToast: Toast; onChanged: () => void; onSkip: () => void; onFinish: () => void; productName: string }) {
  const steps = status.steps;
  // Start at the first essential step that is not done.
  const firstOpen = Math.max(0, steps.findIndex((s) => s.essential && !s.done));
  const [at, setAt] = useState(firstOpen);
  useEffect(() => {
    if (at >= steps.length) setAt(Math.max(0, steps.length - 1));
  }, [at, steps.length]);
  const step = steps[Math.min(at, steps.length - 1)];
  if (!step) return null;
  const last = at >= steps.length - 1;

  return (
    <div className="ob" role="region" aria-label="Setup">
      <header className="ob-head">
        <div>
          <h2 className="ob-title">Set Up {productName}</h2>
          <p className="ob-sub">A few things are needed before the swarm can work on anything. Each step saves on its own; you can stop at any point and come back.</p>
        </div>
        <button type="button" className="btn btn-ghost" onClick={onSkip} title="Close the wizard. It can be reopened from Settings.">
          Skip For Now
        </button>
      </header>
      <div className="ob-body">
        <ol className="ob-steps">
          {steps.map((s, i) => (
            <li key={s.id}>
              <button type="button" className={`ob-step${i === at ? " is-on" : ""}${s.done ? " is-done" : ""}`} aria-current={i === at ? "step" : undefined} onClick={() => setAt(i)}>
                <span className="ob-step-n" aria-hidden="true">
                  {s.done ? "✓" : i + 1}
                </span>
                <span className="ob-step-t">
                  {s.title}
                  {!s.essential && <span className="ob-optional"> optional</span>}
                </span>
              </button>
            </li>
          ))}
        </ol>
        <section className="ob-panel">
          <h3 className="ob-panel-title">
            {at + 1}. {step.title}
            <span className={`vchip vchip-${step.done ? "ok" : step.essential ? "warn" : "ok"} st-pill`}>{step.done ? "done" : step.essential ? "to do" : "optional"}</span>
          </h3>
          <p className="ob-intro">{STEP_INTRO[step.id]}</p>
          <p className="st-hint ob-detail">{step.detail}</p>
          <div className="ob-form" key={step.id}>
            {stepBody(step.id, { onToast, onChanged })}
          </div>
          <footer className="ob-foot">
            <button type="button" className="btn btn-ghost" disabled={at === 0} onClick={() => setAt(at - 1)}>
              Back
            </button>
            <span className="st-spacer" />
            {!step.done && step.essential && <span className="st-hint">This step is not complete yet.</span>}
            {last ? (
              <button type="button" className="btn btn-primary" disabled={!status.complete} onClick={onFinish} title={status.complete ? undefined : `Still missing: ${status.missing.join(", ")}`}>
                Finish
              </button>
            ) : (
              <button type="button" className={`btn${step.done || !step.essential ? " btn-primary" : ""}`} onClick={() => setAt(at + 1)}>
                {step.done || !step.essential ? "Next" : "Next (Leave For Later)"}
              </button>
            )}
          </footer>
        </section>
      </div>
    </div>
  );
}

/** A one-line reminder, where the wizard itself is not shown. */
export function SetupReminder({ status, onResume }: { status: OnboardingStatus; onResume: () => void }) {
  if (status.complete) return null;
  return (
    <div className="banner banner-warn st-notice" role="status">
      Setup is not complete — missing: {status.steps.filter((s) => s.essential && !s.done).map((s) => s.title.toLowerCase()).join(", ")}.{" "}
      <button type="button" className="link-btn" onClick={onResume}>
        Resume setup
      </button>
    </div>
  );
}

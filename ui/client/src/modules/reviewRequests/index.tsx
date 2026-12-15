import { useEffect, useMemo } from "react";
import type { ClientModule, ModuleTabProps } from "../../moduleApi";
import { Reviews } from "./Reviews";
import { isPersonal, reviewState } from "./reviewTypes";
import { useReviews } from "./useReviews";

/**
 * The Review requests tab (module `reviewRequests`). Its data stays live
 * while the module is on, for the navigation badges: requested from the
 * person, and from the person's team — not from a bot, not a draft, not
 * posted yet.
 */
function ReviewsTab({ active, host, setNav, refreshSignal }: ModuleTabProps) {
  const reviews = useReviews();
  const badge = useMemo(() => {
    const draftOf = new Map(reviews.drafts.map((d) => [d.prId, d]));
    const open = reviews.snapshot.prs.filter((p) => !p.authorIsBot && !p.draft && reviewState(p, draftOf.get(p.id)) !== "posted");
    return { me: open.filter(isPersonal).length, team: open.filter((p) => !isPersonal(p)).length };
  }, [reviews.snapshot.prs, reviews.drafts]);
  useEffect(
    () =>
      setNav({
        badges: [
          { value: badge.me, tone: "attn", title: "requested from you personally" },
          { value: badge.team, title: "requested from your team" },
        ],
      }),
    [badge.me, badge.team, setNav],
  );
  const { refresh } = reviews;
  useEffect(() => {
    if (refreshSignal > 0) refresh();
  }, [refreshSignal, refresh]);
  if (!active) return null;
  return <Reviews reviews={reviews} onToast={host.toast} onOpenRun={host.openRunForPr} />;
}

const reviewRequestsModule: ClientModule = { tabs: { reviews: ReviewsTab } };
export default reviewRequestsModule;

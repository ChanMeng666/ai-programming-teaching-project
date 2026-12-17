// Award ranks are permanent. Live likes never change the display order.
export function orderProjects(projects, awardBySlug) {
  return [...projects].sort((a, b) => {
    const ra = awardBySlug(a.slug)?.rank ?? Infinity;
    const rb = awardBySlug(b.slug)?.rank ?? Infinity;
    if (ra !== rb) return ra - rb;
    return (a.submittedAt || '').localeCompare(b.submittedAt || '');
  });
}

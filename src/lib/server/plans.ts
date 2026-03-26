export function getProjectLimit(plan: string): number {
  switch (plan) {
    case 'unlimited':
      return 50;
    default:
      return 3;
  }
}

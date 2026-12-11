export type Difficulty = 'beginner' | 'normal';
export function gridDifficulty(value: string | null): Difficulty {
  return value === 'normal' ? 'normal' : 'beginner';
}

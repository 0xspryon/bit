/**
 * Whether a goal is in YOLO mode, as SQL: its newest turning on is not turned off, and the
 * goal is not over. `goal` is the outer statement's own column holding the goal's id: a
 * constant of this code, never a value.
 */
export const inYoloSql = (goal: string): string =>
  `EXISTS (SELECT 1 FROM goal_yolo INNER JOIN goals AS switched
      ON switched.id = goal_yolo.goal_id
    WHERE goal_yolo.goal_id = ${goal} AND goal_yolo.turned_off_at IS NULL
      AND switched.status IN ('running', 'paused'))`;

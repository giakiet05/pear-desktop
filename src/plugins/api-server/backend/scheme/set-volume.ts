import { z } from '@hono/zod-openapi';

export const SetVolumeSchema = z.object({
  volume: z.number().min(0).max(100),
});

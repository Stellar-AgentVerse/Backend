import { registerAs } from '@nestjs/config';
import { getValidatedEnv } from './env.validation';

export const sorobanConfig = registerAs('soroban', () => ({
  ...getValidatedEnv().stellar,
}));

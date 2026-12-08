import { validateEnv } from './configuration';

describe('validateEnv', () => {
  const base = {
    DATABASE_URL: 'postgresql://u:p@localhost:5432/db?schema=public',
  };

  it('applies defaults for optional vars', () => {
    const cfg = validateEnv({ ...base });
    expect(cfg.PORT).toBe(4000);
    expect(cfg.OTP_DELIVERY_PROVIDER).toBe('console');
    expect(cfg.COMMISSION_RATE).toBe(0.1);
    expect(cfg.NODE_ENV).toBe('development');
  });

  it('coerces numeric strings', () => {
    const cfg = validateEnv({ ...base, PORT: '4000', COMMISSION_RATE: '0.15' });
    expect(cfg.PORT).toBe(4000);
    expect(cfg.COMMISSION_RATE).toBe(0.15);
  });

  it('throws on a missing required var (DATABASE_URL)', () => {
    expect(() => validateEnv({})).toThrow(/DATABASE_URL/);
  });

  it('rejects an invalid OTP provider', () => {
    expect(() => validateEnv({ ...base, OTP_DELIVERY_PROVIDER: 'carrier' })).toThrow();
  });

  describe('stripe', () => {
    it('treats blank keys as unset (blank Railway vars)', () => {
      const cfg = validateEnv({ ...base, STRIPE_SECRET_KEY: '', STRIPE_WEBHOOK_SECRET: '  ' });
      expect(cfg.STRIPE_SECRET_KEY).toBeUndefined();
      expect(cfg.STRIPE_WEBHOOK_SECRET).toBeUndefined();
    });

    it('accepts a sandbox key in development', () => {
      expect(
        validateEnv({ ...base, STRIPE_SECRET_KEY: 'sk_test_abc' }).STRIPE_SECRET_KEY,
      ).toBe('sk_test_abc');
    });

    it.each(['development', 'test', 'staging'])(
      'refuses a LIVE key outside production (%s)',
      (NODE_ENV) => {
        expect(() =>
          validateEnv({
            ...base,
            NODE_ENV,
            STRIPE_SECRET_KEY: 'sk_live_abc',
            STRIPE_WEBHOOK_SECRET: 'whsec_x',
            JWT_ACCESS_SECRET: 'x'.repeat(48),
            MEILISEARCH_API_KEY: 'search-key',
          }),
        ).toThrow(/LIVE key/);
      },
    );

    it('allows a live key in production', () => {
      expect(() =>
        validateEnv({
          ...base,
          NODE_ENV: 'production',
          STRIPE_SECRET_KEY: 'sk_live_abc',
          STRIPE_WEBHOOK_SECRET: 'whsec_x',
          JWT_ACCESS_SECRET: 'x'.repeat(48),
          MEILISEARCH_API_KEY: 'search-key',
        }),
      ).not.toThrow();
    });

    it.each(['production', 'staging'])('requires both keys in %s (no mock mode)', (NODE_ENV) => {
      const env = {
        ...base,
        NODE_ENV,
        JWT_ACCESS_SECRET: 'x'.repeat(48),
        MEILISEARCH_API_KEY: 'search-key',
      };
      expect(() => validateEnv(env)).toThrow(/STRIPE_SECRET_KEY/);
      expect(() => validateEnv({ ...env, STRIPE_SECRET_KEY: 'sk_test_abc' })).toThrow(
        /STRIPE_WEBHOOK_SECRET/,
      );
      expect(() =>
        validateEnv({ ...env, STRIPE_SECRET_KEY: 'sk_test_abc', STRIPE_WEBHOOK_SECRET: 'whsec_x' }),
      ).not.toThrow();
    });
  });

  describe('production secrets', () => {
    const prod = {
      ...base,
      NODE_ENV: 'production',
      STRIPE_SECRET_KEY: 'sk_live_abc',
      STRIPE_WEBHOOK_SECRET: 'whsec_x',
      MEILISEARCH_API_KEY: 'search-key',
    };
    const strong = 'x'.repeat(48);

    it('refuses the dev default JWT secret', () => {
      expect(() => validateEnv(prod)).toThrow(/JWT_ACCESS_SECRET/);
    });

    it('refuses a blank secret (blank Railway vars bypass zod defaults)', () => {
      expect(() => validateEnv({ ...prod, JWT_ACCESS_SECRET: '' })).toThrow(/JWT_ACCESS_SECRET/);
    });

    it('refuses a short secret', () => {
      expect(() => validateEnv({ ...prod, JWT_ACCESS_SECRET: 'short' })).toThrow(/32 characters/);
    });

    it('accepts a long unique secret', () => {
      expect(validateEnv({ ...prod, JWT_ACCESS_SECRET: strong }).NODE_ENV).toBe('production');
    });

    it('accepts an RS256 key pair instead of a secret', () => {
      expect(() =>
        validateEnv({ ...prod, JWT_ACCESS_PRIVATE_KEY: 'priv', JWT_ACCESS_PUBLIC_KEY: 'pub' }),
      ).not.toThrow();
    });

    it('rejects half a key pair', () => {
      expect(() =>
        validateEnv({ ...prod, JWT_ACCESS_SECRET: strong, JWT_ACCESS_PRIVATE_KEY: 'priv' }),
      ).toThrow(/set together/);
    });

    it('also applies to staging', () => {
      expect(() =>
        validateEnv({
          ...base,
          NODE_ENV: 'staging',
          STRIPE_SECRET_KEY: 'sk_test_abc',
          STRIPE_WEBHOOK_SECRET: 'whsec_x',
        }),
      ).toThrow(/JWT_ACCESS_SECRET/);
    });

    it('refuses the default search key', () => {
      expect(() =>
        validateEnv({ ...prod, JWT_ACCESS_SECRET: strong, MEILISEARCH_API_KEY: '' }),
      ).toThrow(/MEILISEARCH_API_KEY/);
    });

    it('does not apply in development', () => {
      expect(() => validateEnv({ ...base, NODE_ENV: 'development' })).not.toThrow();
    });
  });
});

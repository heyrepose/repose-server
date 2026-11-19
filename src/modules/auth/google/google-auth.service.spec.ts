import { GoogleAuthService } from './google-auth.service';

const verifyIdToken = jest.fn();
jest.mock('google-auth-library', () => ({
  OAuth2Client: jest.fn().mockImplementation(() => ({ verifyIdToken })),
}));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { OAuth2Client } = require('google-auth-library') as { OAuth2Client: jest.Mock };

const build = (clientId?: string) =>
  new GoogleAuthService({ get: () => clientId } as never);

const payload = (over: Record<string, unknown> = {}) => ({
  getPayload: () => ({
    sub: 'g-123',
    email: 'amara@repose.ae',
    email_verified: true,
    name: 'Amara',
    picture: 'https://pic',
    ...over,
  }),
});

describe('GoogleAuthService', () => {
  beforeEach(() => jest.clearAllMocks());

  it('is disabled (503) when GOOGLE_CLIENT_ID is unset or blank', async () => {
    for (const id of [undefined, '', '   ']) {
      await expect(build(id).verify('tok')).rejects.toMatchObject({
        errorCode: 'AUTH_GOOGLE_NOT_CONFIGURED',
      });
    }
    expect(verifyIdToken).not.toHaveBeenCalled();
  });

  it('verifies the token against OUR client id as audience and returns the identity', async () => {
    verifyIdToken.mockResolvedValue(payload());
    const id = await build('client-abc').verify('tok');

    expect(OAuth2Client).toHaveBeenCalledWith('client-abc');
    expect(verifyIdToken).toHaveBeenCalledWith({ idToken: 'tok', audience: 'client-abc' });
    expect(id).toEqual({
      sub: 'g-123',
      email: 'amara@repose.ae',
      name: 'Amara',
      picture: 'https://pic',
    });
  });

  it('maps any library rejection (bad signature, expired, wrong audience) to a generic 401', async () => {
    verifyIdToken.mockRejectedValue(new Error('Wrong recipient, payload audience != requiredAudience'));
    await expect(build('client-abc').verify('tok')).rejects.toMatchObject({
      errorCode: 'AUTH_GOOGLE_INVALID',
      message: expect.not.stringContaining('audience'), // internals are not leaked to the client
    });
  });

  it('rejects an unverified Google email — it must never be used to claim an account', async () => {
    verifyIdToken.mockResolvedValue(payload({ email_verified: false }));
    await expect(build('client-abc').verify('tok')).rejects.toMatchObject({
      errorCode: 'AUTH_GOOGLE_EMAIL_UNVERIFIED',
    });
  });

  it.each([
    ['missing email_verified', { email_verified: undefined }],
    ['string "true"', { email_verified: 'true' }],
  ])('treats %s as unverified', async (_n, over) => {
    verifyIdToken.mockResolvedValue(payload(over));
    await expect(build('client-abc').verify('tok')).rejects.toMatchObject({
      errorCode: 'AUTH_GOOGLE_EMAIL_UNVERIFIED',
    });
  });

  it.each([
    ['no sub', { sub: undefined }],
    ['no email', { email: undefined }],
  ])('rejects a payload with %s', async (_n, over) => {
    verifyIdToken.mockResolvedValue(payload(over));
    await expect(build('client-abc').verify('tok')).rejects.toMatchObject({
      errorCode: 'AUTH_GOOGLE_INVALID',
    });
  });

  it('rejects an empty payload', async () => {
    verifyIdToken.mockResolvedValue({ getPayload: () => undefined });
    await expect(build('client-abc').verify('tok')).rejects.toMatchObject({
      errorCode: 'AUTH_GOOGLE_INVALID',
    });
  });
});

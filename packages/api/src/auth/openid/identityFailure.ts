import type { Response } from 'express';
import type { OpenIDRequest, OpenIDTokenSet, OpenIDUser } from './types';
import type { OpenIDFamilyService } from './family';
import { clearSessionHintCookie } from '~/oauth/csrf';
import { OpenIDFamilyError } from './familyErrors';

type IdentityCode = 'OPENID_FAMILY_REAUTH_REQUIRED' | 'OPENID_FAMILY_IDENTITY_MISMATCH';
type Input = {
  req: OpenIDRequest;
  res: Response;
  user: OpenIDUser;
  tokens: OpenIDTokenSet;
  code: IdentityCode;
};
type Responder = (error: unknown, req: OpenIDRequest, res: Response) => Promise<Response>;

/** A confirmed identity failure terminates only the exact, privately acknowledged family generation. */
export function createOpenIDRefreshIdentityFailureResponder(deps: {
  family: Pick<OpenIDFamilyService, 'isEnabled' | 'retireForIdentityFailure'>;
  respondFailure: Responder;
}): (input: Input) => Promise<Response | void> {
  return async ({ req, res, user, tokens, code }: Input): Promise<Response | void> => {
    if (!(await deps.family.isEnabled())) {
      clearSessionHintCookie(res);
      return res.status(401).redirect('/login'); // Preserve the explicitly disabled native mode.
    }
    try {
      const retired = await deps.family.retireForIdentityFailure({ req, user, tokens });
      if (!retired) throw new OpenIDFamilyError('OPENID_FAMILY_UNAVAILABLE');
      return deps.respondFailure(new OpenIDFamilyError(code), req, res);
    } catch (error) {
      return deps.respondFailure(
        error instanceof OpenIDFamilyError
          ? error
          : new OpenIDFamilyError('OPENID_FAMILY_UNAVAILABLE'),
        req,
        res,
      );
    }
  };
}

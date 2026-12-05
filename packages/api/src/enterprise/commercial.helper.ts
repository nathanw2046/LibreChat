const admissionUrl = 'https://mt-license.example.test/api/v1/internal/lc-access';

export function mockCommercialAdmission() {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    MT_ADMISSION_URL: admissionUrl,
    MT_ADMISSION_TOKEN: 'test-license-service-token',
  });
  const decision = jest.fn(async () => Response.json({ commercial: true, allowed: true }));
  const fetch = globalThis.fetch;
  jest.spyOn(globalThis, 'fetch').mockImplementation((input, options) => {
    return input === admissionUrl ? decision() : fetch(input, options);
  });
  return decision;
}

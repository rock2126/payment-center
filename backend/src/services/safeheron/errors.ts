export type SafeheronProviderErrorKind = 'http' | 'api';

/** 保留上游错误类别供接口层稳定映射，同时避免依赖解析 Error.message。 */
export class SafeheronProviderError extends Error {
  constructor(
    readonly kind: SafeheronProviderErrorKind,
    readonly path: string,
    message: string,
    readonly providerCode?: number,
    readonly httpStatus?: number,
    readonly retryable = false,
  ) {
    super(message);
    this.name = 'SafeheronProviderError';
  }
}

export type GasServiceLookupErrorCode =
  | 'INVALID_TX_KEY'
  | 'NOT_FOUND'
  | 'PROVIDER_REQUEST_FAILED';

export class GasServiceLookupError extends Error {
  constructor(
    readonly errCode: GasServiceLookupErrorCode,
    readonly httpStatus: 400 | 404 | 502 | 503,
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'GasServiceLookupError';
  }
}

export function mapGasServiceLookupError(error: unknown): GasServiceLookupError {
  if (error instanceof GasServiceLookupError) return error;

  if (error instanceof SafeheronProviderError) {
    const notFound = error.httpStatus === 404
      || /not\s+found|does\s+not\s+exist|not\s+exist|不存在|未找到/i.test(error.message);
    if (notFound) {
      return new GasServiceLookupError('NOT_FOUND', 404, 'Gas Service transaction not found', false);
    }
    return new GasServiceLookupError(
      'PROVIDER_REQUEST_FAILED',
      error.retryable ? 503 : 502,
      'Safeheron Gas Service query failed',
      error.retryable,
    );
  }

  return new GasServiceLookupError(
    'PROVIDER_REQUEST_FAILED',
    503,
    'Safeheron Gas Service is temporarily unavailable',
    true,
  );
}

import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Logger,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ThrottlerGuard } from '@nestjs/throttler';
import { ConfigService } from '@nestjs/config';
import type { Request, Response } from 'express';
import { ExtractJwt } from 'passport-jwt';
import type { AuthTokens, MeResponse } from '@facturation/core';
import { AuthService, type TokenPair } from './auth.service';
import { CurrentUser } from './decorators/current-user.decorator';
import { Public } from './decorators/public.decorator';
import { MailService, PasswordResetNotDelivered } from '../mail/mail.service';
import { ConfirmPasswordResetDto, RequestPasswordResetDto } from './dto/password-reset.dto';
import { TotpCodeDto, TotpConfirmDto } from './dto/totp.dto';
import { LoginDto } from './dto/login.dto';
import type { AuthenticatedSession } from './jwt.strategy';

const REFRESH_COOKIE = 'refresh_token';
// Path '/' : le cookie doit être renvoyé par le navigateur sur les requêtes
// proxifiées /api/auth/refresh et /api/auth/logout (le navigateur voit le path
// côté origine web, pas le path interne de l'API). '/auth' ne matcherait pas.
const COOKIE_PATH = '/';

function refreshCookie(req: Request): string | undefined {
  const value: unknown = req.cookies?.[REFRESH_COOKIE];
  return typeof value === 'string' && value ? value : undefined;
}

@ApiTags('Auth')
@Controller('auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly config: ConfigService,
    private readonly mail: MailService,
  ) {}

  @Public()
  @UseGuards(ThrottlerGuard)
  @Post('password-reset/request')
  @HttpCode(HttpStatus.NO_CONTENT)
  async requestPasswordReset(@Body() dto: RequestPasswordResetDto): Promise<void> {
    const email = dto.email.toLowerCase();
    const token = await this.authService.issuePasswordReset(email);
    if (token) {
      void this.mail.sendPasswordReset(email, token).catch(async (error: unknown) => {
        if (error instanceof PasswordResetNotDelivered) {
          await this.authService.releasePasswordReset(token);
        }
        Logger.warn('Échec de livraison du courriel de réinitialisation.', 'AuthController');
      }).catch(() => {
        Logger.warn('Libération du lien de réinitialisation non confirmée.', 'AuthController');
      });
    }
  }

  @Public()
  @UseGuards(ThrottlerGuard)
  @Post('password-reset/confirm')
  @HttpCode(HttpStatus.NO_CONTENT)
  confirmPasswordReset(@Body() dto: ConfirmPasswordResetDto): Promise<void> {
    return this.authService.confirmPasswordReset(dto.token, dto.password);
  }

  // ---------------------------------------------------------------------------
  // POST /auth/login
  // ---------------------------------------------------------------------------

  @Public()
  @UseGuards(ThrottlerGuard)
  @Post('login')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Connexion' })
  async login(
    @Body() dto: LoginDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AuthTokens> {
    const pair = await this.authService.login(dto.email, dto.password, dto.code, dto.rememberMe);

    return this.sendTokens(res, pair);
  }

  @Get('totp')
  @Header('Cache-Control', 'no-store')
  totpStatus(@CurrentUser() session: AuthenticatedSession) {
    return this.authService.totpStatus(session.id);
  }

  @Post('totp/setup')
  @UseGuards(ThrottlerGuard)
  @Header('Cache-Control', 'no-store')
  beginTotp(@CurrentUser() session: AuthenticatedSession) {
    return this.authService.beginTotp(session);
  }

  @Post('totp/confirm')
  @UseGuards(ThrottlerGuard)
  @Header('Cache-Control', 'no-store')
  confirmTotp(@CurrentUser() session: AuthenticatedSession, @Body() dto: TotpConfirmDto) {
    return this.authService.issueRecoveryCodes(session, dto.code, {
      setup: dto.setup,
      currentPassword: dto.currentPassword,
    });
  }

  @Post('totp/recovery-codes')
  @UseGuards(ThrottlerGuard)
  @Header('Cache-Control', 'no-store')
  regenerateCodes(@CurrentUser() session: AuthenticatedSession, @Body() dto: TotpCodeDto) {
    return this.authService.issueRecoveryCodes(session, dto.code);
  }

  // ---------------------------------------------------------------------------
  // POST /auth/refresh
  // ---------------------------------------------------------------------------

  @Public()
  @UseGuards(ThrottlerGuard)
  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Renouveler les tokens' })
  async refresh(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AuthTokens> {
    const rawToken = refreshCookie(req);

    if (!rawToken) {
      throw new UnauthorizedException('Cookie refresh_token manquant');
    }

    const previousAccessToken = ExtractJwt.fromAuthHeaderAsBearerToken()(req);
    const resumeProof = req.get('X-Session-Resume');
    const proof = previousAccessToken && !resumeProof ? { accessToken: previousAccessToken }
      : resumeProof && !req.get('Authorization') ? { resumeProof }
        : null;
    if (!proof) throw new UnauthorizedException('Preuve de renouvellement manquante ou invalide');
    const pair = await this.authService.refresh(rawToken, proof);

    return this.sendTokens(res, pair);
  }

  // ---------------------------------------------------------------------------
  // POST /auth/logout
  // ---------------------------------------------------------------------------

  @Post('logout')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Déconnexion' })
  async logout(
    @CurrentUser() session: AuthenticatedSession,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<void> {
    const rawToken = refreshCookie(req);
    if (await this.authService.logout(session.id, session.sessionId, rawToken)) {
      this.clearRefreshCookie(res);
    }
  }

  @Public()
  @UseGuards(ThrottlerGuard)
  @Post('logout/session')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Révoquer la session du cookie' })
  async logoutSession(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<void> {
    const webOrigin = this.config.get<string>('WEB_ORIGIN') ?? 'http://localhost:4000';
    if (req.get('Origin') !== webOrigin) {
      throw new ForbiddenException('Origine de déconnexion invalide');
    }

    const rawToken = refreshCookie(req);
    const previousAccessToken = ExtractJwt.fromAuthHeaderAsBearerToken()(req);
    if (!rawToken || (req.get('Authorization') && !previousAccessToken)) {
      throw new UnauthorizedException('Session de déconnexion non confirmée');
    }

    await this.authService.logoutWithRefreshToken(rawToken, previousAccessToken ?? undefined);
    this.clearRefreshCookie(res);
  }

  // ---------------------------------------------------------------------------
  // GET /auth/me
  // ---------------------------------------------------------------------------

  @Get('me')
  @ApiOperation({ summary: 'Utilisateur courant' })
  me(@CurrentUser() user: AuthenticatedSession): MeResponse {
    return this.authService.toAuthUser(user);
  }

  // ---------------------------------------------------------------------------
  // Helpers cookie
  // ---------------------------------------------------------------------------

  private sendTokens(res: Response, pair: TokenPair): AuthTokens {
    const { tokens, refreshToken, fixedExpiry } = pair;
    const secure = this.config.get<string>('COOKIE_SECURE') === 'true';
    if (fixedExpiry) {
      const remainingMs = fixedExpiry.getTime() - Date.now();
      if (remainingMs <= 0) throw new UnauthorizedException('Session expirée');
      if (remainingMs <= tokens.expiresInSec * 1000) {
        tokens.sessionEndsInMs = remainingMs;
      }
    }

    res.cookie(REFRESH_COOKIE, refreshToken, {
      httpOnly: true,
      secure,
      sameSite: 'lax',
      path: COOKIE_PATH,
      // Max-Age est relatif à la réception et prime sur Expires.
      ...(fixedExpiry ? { expires: fixedExpiry } : { maxAge: this.authService.refreshTtlSeconds * 1000 }),
    });
    return tokens;
  }

  private clearRefreshCookie(res: Response): void {
    res.cookie(REFRESH_COOKIE, '', {
      httpOnly: true,
      secure: this.config.get<string>('COOKIE_SECURE') === 'true',
      sameSite: 'lax',
      path: COOKIE_PATH,
      maxAge: 0,
    });
  }
}

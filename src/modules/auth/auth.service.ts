import {
  Injectable,
  UnauthorizedException,
  ConflictException,
  NotFoundException,
  BadRequestException,
  Logger,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { UsersService } from '../users/users.service';
import { PrismaService } from '../../prisma/prisma.service';
import * as bcrypt from 'bcryptjs';
import * as nodemailer from 'nodemailer';
import { randomInt } from 'crypto';
import { RegisterDto } from './dto/register.dto';
import { LoginDto } from './dto/login.dto';
import { UpdateCompanyProfileDto } from './dto/update-company-profile.dto';
import { ForgotPasswordDto } from './dto/forgot-password.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';
import { UserRole } from '@prisma/client';

interface PasswordResetEntry {
  userId: string;
  codeHash: string;
  expiresAt: number;
  attempts: number;
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  private readonly resetCodes = new Map<string, PasswordResetEntry>();
  private readonly transporter: nodemailer.Transporter;

  constructor(
    private usersService: UsersService,
    private jwtService: JwtService,
    private prisma: PrismaService,
  ) {
    this.transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST || 'localhost',
      port: parseInt(process.env.SMTP_PORT || '587', 10),
      secure: false,
      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS,
      },
    });
  }

  async register(registerDto: RegisterDto) {
    const existingUser = await this.usersService.findByEmail(registerDto.email);
    if (existingUser) {
      throw new ConflictException('User with this email already exists');
    }

    const existingCompany = await this.prisma.company.findFirst({
      where: { name: registerDto.companyName },
    });
    if (existingCompany) {
      throw new ConflictException('A company with this name already exists');
    }

    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(registerDto.password, salt);

    const user = await this.prisma.user.create({
      data: {
        email: registerDto.email,
        passwordHash,
        firstName: registerDto.firstName,
        lastName: registerDto.lastName,
        role: UserRole.ADMIN,
        company: {
          create: {
            name: registerDto.companyName,
            logoUrl: registerDto.logoDataUrl || null,
          },
        },
      },
      include: {
        company: true,
      },
    });

    return this.generateToken(user.id, user.email, user.role);
  }

  async login(loginDto: LoginDto) {
    const user = await this.usersService.findByEmail(loginDto.email);
    if (!user) {
      throw new UnauthorizedException('Invalid credentials');
    }

    const isPasswordValid = await bcrypt.compare(loginDto.password, user.passwordHash);
    if (!isPasswordValid) {
      throw new UnauthorizedException('Invalid credentials');
    }

    return this.generateToken(user.id, user.email, user.role, user.candidate?.id);
  }

  private generateToken(userId: string, email: string, role: string, candidateId?: string) {
    const payload: any = { sub: userId, email, role };
    if (candidateId) {
      payload.candidateId = candidateId;
    }
    return {
      accessToken: this.jwtService.sign(payload),
    };
  }

  async checkEmailExists(email: string): Promise<boolean> {
    const user = await this.usersService.findByEmail(email);
    return !!user;
  }

  async updateCompanyProfile(userId: string, dto: UpdateCompanyProfileDto) {
    // 1. Prepare updates for the User model
    const userUpdates: any = {};
    if (dto.firstName !== undefined) userUpdates.firstName = dto.firstName;
    if (dto.lastName !== undefined) userUpdates.lastName = dto.lastName;

    // 2. Prepare updates for the Company model
    const companyUpdates: any = {};
    if (dto.companyName !== undefined) companyUpdates.name = dto.companyName;
    if (dto.companyEmail !== undefined) companyUpdates.email = dto.companyEmail;
    if (dto.websiteUrl !== undefined) companyUpdates.websiteUrl = dto.websiteUrl;
    if (dto.description !== undefined) companyUpdates.description = dto.description;
    if (dto.logoDataUrl !== undefined) companyUpdates.logoUrl = dto.logoDataUrl;

    // 3. Update in Database
    const updatedUser = await this.prisma.user.update({
      where: { id: userId },
      data: {
        ...userUpdates,
        company: Object.keys(companyUpdates).length > 0 ? {
          update: companyUpdates
        } : undefined,
      },
      include: {
        company: true,
      },
    });

    return {
      message: 'Profile updated successfully',
      user: {
        id: updatedUser.id,
        email: updatedUser.email,
        firstName: updatedUser.firstName,
        lastName: updatedUser.lastName,
        role: updatedUser.role,
        company: updatedUser.company,
      }
    };
  }

  async getProfile(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: {
        company: true,
        candidate: true,
      },
    });
    if (!user) {
      throw new NotFoundException('User not found');
    }
    return user;
  }

  async forgotPassword(dto: ForgotPasswordDto) {
    const normalizedEmail = dto.email.trim().toLowerCase();
    const user = await this.prisma.user.findFirst({
      where: {
        email: {
          equals: normalizedEmail,
          mode: 'insensitive',
        },
      },
    });

    if (!user) {
      throw new NotFoundException('No account found with this email address.');
    }

    const code = String(randomInt(100000, 1000000));
    const codeHash = await bcrypt.hash(code, 10);
    const expiresAt = Date.now() + 15 * 60 * 1000; // 15 minutes

    this.resetCodes.set(normalizedEmail, {
      userId: user.id,
      codeHash,
      expiresAt,
      attempts: 0,
    });

    const frontendUrl = (process.env.FRONTEND_URL || 'http://localhost:3000').replace(/\/$/, '');
    const resetLink = `${frontendUrl}/forgot-password?email=${encodeURIComponent(user.email)}&code=${code}`;

    let emailSent = false;
    try {
      await this.transporter.sendMail({
        from: process.env.SMTP_FROM || `"ProctorAI" <${process.env.SMTP_USER || 'no-reply@proctorai.local'}>`,
        to: user.email,
        subject: 'ProctorAI - Password Reset Verification Code',
        html: `
          <div style="font-family: Arial, sans-serif; max-width: 520px; margin: 0 auto; padding: 24px; border: 1px solid #d9e4de; border-radius: 12px; color: #163328;">
            <h2 style="margin-top: 0; color: #2d4a3e;">Reset Your Password</h2>
            <p>Hi ${user.firstName || 'there'},</p>
            <p>We received a request to reset the password for your ProctorAI account (<strong>${user.email}</strong>).</p>
            <p style="margin: 20px 0 8px; font-size: 13px; color: #59605d;">Use this 6-digit verification code (valid for 15 minutes):</p>
            <div style="font-size: 32px; font-weight: bold; letter-spacing: 6px; padding: 14px 20px; background: #e9f0ec; color: #163328; border-radius: 8px; text-align: center;">
              ${code}
            </div>
            <p style="margin: 20px 0;">
              Or click the button below to fill the code automatically:
            </p>
            <p style="text-align: center;">
              <a href="${resetLink}" style="display: inline-block; background: #2d4a3e; color: #ffffff; text-decoration: none; padding: 12px 22px; border-radius: 8px; font-weight: 600;">
                Reset Password
              </a>
            </p>
            <p style="font-size: 12px; color: #727974; margin-top: 24px;">
              If you did not request a password reset, you can safely ignore this email.
            </p>
          </div>
        `,
      });
      emailSent = true;
      this.logger.log(`Password reset code emailed to ${user.email}`);
    } catch (err) {
      this.logger.warn(
        `SMTP email delivery failed for ${user.email}: ${(err as Error).message}. Fallback reset code logged for local development: ${code}`,
      );
    }

    return {
      message: emailSent
        ? 'A 6-digit password reset code has been sent to your email address.'
        : 'Verification code generated. Check your email or backend console logs if SMTP is unavailable.',
      emailSent,
    };
  }

  async resetPassword(dto: ResetPasswordDto) {
    const normalizedEmail = dto.email.trim().toLowerCase();
    const entry = this.resetCodes.get(normalizedEmail);

    if (!entry) {
      throw new BadRequestException('No active password reset request found. Please request a new code.');
    }

    if (Date.now() > entry.expiresAt) {
      this.resetCodes.delete(normalizedEmail);
      throw new BadRequestException('The verification code has expired. Please request a new code.');
    }

    if (entry.attempts >= 5) {
      this.resetCodes.delete(normalizedEmail);
      throw new BadRequestException('Too many invalid attempts. Please request a new verification code.');
    }

    const isCodeValid = await bcrypt.compare(dto.code.trim(), entry.codeHash);
    if (!isCodeValid) {
      entry.attempts += 1;
      throw new BadRequestException('Invalid verification code. Please check the 6-digit code and try again.');
    }

    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(dto.newPassword, salt);

    await this.prisma.user.update({
      where: { id: entry.userId },
      data: { passwordHash },
    });

    this.resetCodes.delete(normalizedEmail);
    this.logger.log(`Password successfully reset for user ${normalizedEmail}`);

    return {
      message: 'Your password has been reset successfully. You can now sign in with your new password.',
    };
  }
}

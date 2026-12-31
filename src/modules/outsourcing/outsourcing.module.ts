import { Module } from '@nestjs/common';
import { Br07Module } from '../br07/br07.module';
import { OutsourcingController } from './outsourcing.controller';
import { OutsourcingService } from './outsourcing.service';

// 063: the external engineer's repair result / part returns / dispatch release reuse the BR-07 service
@Module({ imports: [Br07Module], controllers: [OutsourcingController], providers: [OutsourcingService] })
export class OutsourcingModule {}

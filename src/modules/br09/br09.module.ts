import { Module } from '@nestjs/common';
import { Br09Controller } from './br09.controller';
import { Br09Service } from './br09.service';
import { Br09DeskController } from './br09-desk.controller';
import { Br09DeskService } from './br09-desk.service';

@Module({ controllers: [Br09Controller, Br09DeskController], providers: [Br09Service, Br09DeskService], exports: [Br09Service] })
export class Br09Module {}

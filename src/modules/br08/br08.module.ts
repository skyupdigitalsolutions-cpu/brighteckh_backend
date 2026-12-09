import { Module } from '@nestjs/common';
import { Br08Controller } from './br08.controller';
import { Br08Service } from './br08.service';
import { Br08DeskController } from './br08-desk.controller';
import { Br08DeskService } from './br08-desk.service';

@Module({ controllers: [Br08Controller, Br08DeskController], providers: [Br08Service, Br08DeskService], exports: [Br08Service] })
export class Br08Module {}

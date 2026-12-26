// Starter templates for an empty diagram page: flow, swimlanes, mind map, and architecture.
// Every label is provided by the caller from the active locale catalog.

import type { DiagramPage } from './format'

export type DiagramTemplateId = 'flow' | 'lane' | 'mind' | 'arch'

export interface DiagramTemplateWords {
  flow: {
    start: string
    step: string
    check: string
    done: string
    revise: string
    yes: string
    no: string
  }
  lane: {
    requester: string
    handler: string
    reviewer: string
    submit: string
    handle: string
    approve: string
    done: string
    pass: string
    return: string
  }
  mind: {
    topic: string
    first: string
    second: string
    third: string
    detail1: string
    detail2: string
  }
  arch: {
    client: string
    gateway: string
    serviceA: string
    serviceB: string
    database: string
  }
}

export const DIAGRAM_TEMPLATE_IDS: readonly DiagramTemplateId[] = ['flow', 'lane', 'mind', 'arch']

/** Builds a placed page for one of the four empty-diagram starter templates. */
export function buildDiagramTemplate(
  id: DiagramTemplateId,
  pageId: string,
  pageName: string,
  w: DiagramTemplateWords,
): DiagramPage {
  switch (id) {
    case 'flow':
      return {
        id: pageId,
        name: pageName,
        direction: 'down',
        nodes: [
          { id: 'n1', shape: 'start-end', text: w.flow.start, x: 12, y: 0, w: 124, h: 44 },
          { id: 'n2', shape: 'step', text: w.flow.step, x: 0, y: 100, w: 148, h: 52 },
          { id: 'n3', shape: 'decision', text: w.flow.check, x: 0, y: 208, w: 148, h: 84 },
          {
            id: 'n4',
            shape: 'start-end',
            text: w.flow.done,
            color: 'green',
            x: 12,
            y: 356,
            w: 124,
            h: 44,
          },
          { id: 'n5', shape: 'step', text: w.flow.revise, x: 220, y: 224, w: 148, h: 52 },
        ],
        edges: [
          { from: 'n1', to: 'n2' },
          { from: 'n2', to: 'n3' },
          { from: 'n3', to: 'n4', text: w.flow.yes },
          { from: 'n3', to: 'n5', text: w.flow.no },
          { from: 'n5', to: 'n2' },
        ],
      }
    case 'lane':
      return {
        id: pageId,
        name: pageName,
        direction: 'right',
        nodes: [
          { id: 'l1', shape: 'lane', text: w.lane.requester, x: 0, y: 0, w: 880, h: 140 },
          { id: 'l2', shape: 'lane', text: w.lane.handler, x: 0, y: 140, w: 880, h: 140 },
          { id: 'l3', shape: 'lane', text: w.lane.reviewer, x: 0, y: 280, w: 880, h: 140 },
          {
            id: 'n1',
            shape: 'start-end',
            text: w.lane.submit,
            lane: 'l1',
            x: 72,
            y: 48,
            w: 124,
            h: 44,
          },
          {
            id: 'n2',
            shape: 'step',
            text: w.lane.handle,
            lane: 'l2',
            x: 264,
            y: 184,
            w: 148,
            h: 52,
          },
          {
            id: 'n3',
            shape: 'decision',
            text: w.lane.approve,
            lane: 'l3',
            x: 460,
            y: 308,
            w: 148,
            h: 84,
          },
          {
            id: 'n4',
            shape: 'start-end',
            text: w.lane.done,
            color: 'green',
            lane: 'l1',
            x: 672,
            y: 48,
            w: 124,
            h: 44,
          },
        ],
        edges: [
          { from: 'n1', to: 'n2' },
          { from: 'n2', to: 'n3' },
          { from: 'n3', to: 'n4', text: w.lane.pass },
          { from: 'n3', to: 'n2', text: w.lane.return },
        ],
      }
    case 'mind':
      return {
        id: pageId,
        name: pageName,
        direction: 'right',
        nodes: [
          {
            id: 'n1',
            shape: 'start-end',
            text: w.mind.topic,
            color: 'blue',
            x: 0,
            y: 130,
            w: 124,
            h: 44,
          },
          { id: 'n2', shape: 'step', text: w.mind.first, x: 210, y: 24, w: 148, h: 52 },
          { id: 'n3', shape: 'step', text: w.mind.second, x: 210, y: 128, w: 148, h: 52 },
          { id: 'n4', shape: 'step', text: w.mind.third, x: 210, y: 232, w: 148, h: 52 },
          { id: 'n5', shape: 'text', text: w.mind.detail1, x: 430, y: 6, w: 120, h: 30 },
          { id: 'n6', shape: 'text', text: w.mind.detail2, x: 430, y: 62, w: 120, h: 30 },
        ],
        edges: [
          {
            from: 'n1',
            to: 'n2',
            fromSide: 'right',
            toSide: 'left',
            route: 'curve',
            arrow: 'none',
          },
          {
            from: 'n1',
            to: 'n3',
            fromSide: 'right',
            toSide: 'left',
            route: 'curve',
            arrow: 'none',
          },
          {
            from: 'n1',
            to: 'n4',
            fromSide: 'right',
            toSide: 'left',
            route: 'curve',
            arrow: 'none',
          },
          {
            from: 'n2',
            to: 'n5',
            fromSide: 'right',
            toSide: 'left',
            route: 'curve',
            arrow: 'none',
          },
          {
            from: 'n2',
            to: 'n6',
            fromSide: 'right',
            toSide: 'left',
            route: 'curve',
            arrow: 'none',
          },
        ],
      }
    case 'arch':
      return {
        id: pageId,
        name: pageName,
        direction: 'right',
        nodes: [
          {
            id: 'n1',
            shape: 'step',
            text: w.arch.client,
            color: 'blue',
            x: 0,
            y: 110,
            w: 148,
            h: 52,
          },
          { id: 'n2', shape: 'step', text: w.arch.gateway, x: 230, y: 110, w: 148, h: 52 },
          {
            id: 'n3',
            shape: 'step',
            text: w.arch.serviceA,
            color: 'violet',
            x: 460,
            y: 30,
            w: 148,
            h: 52,
          },
          {
            id: 'n4',
            shape: 'step',
            text: w.arch.serviceB,
            color: 'violet',
            x: 460,
            y: 190,
            w: 148,
            h: 52,
          },
          {
            id: 'n5',
            shape: 'data',
            text: w.arch.database,
            color: 'green',
            x: 690,
            y: 102,
            w: 132,
            h: 68,
          },
        ],
        edges: [
          { from: 'n1', to: 'n2' },
          { from: 'n2', to: 'n3' },
          { from: 'n2', to: 'n4' },
          { from: 'n3', to: 'n5' },
          { from: 'n4', to: 'n5' },
        ],
      }
  }
}

// The robot backend contract v1: a world owns bodies and
// time; the language owns decls, the safety gate, the control loop and policies. A backend never
// clips or refuses: every target it sees has already passed the gate. Angles in radians, times in
// seconds on the WORLD clock. Browser-safe.
import type { RobotDesc } from './robots.ts'

export type BodyState = { t: number, q: Float64Array, qd: Float64Array } // joint order = desc.joints order

export interface World {
  readonly name: string // 'kin' (built-in, Tin prelude), 'mujoco', 'py' …
  readonly paced: boolean // true = real time (hardware/bridge): the loop sleeps; false = virtual clock
  add(desc: RobotDesc, opts?: { id?: string, keyframe?: string }): number
  read(body: number): BodyState // never advances time
  write(body: number, targets: Float64Array): void // FULL targets, already gated
  step(seconds: number): void | Promise<void> // advance the whole world; a world behind a process may answer later (read() is valid once it has)
  now(): number
  base?(body: number): { pos: number[], quat: number[] } | undefined
  /** a floating base's angular velocity in its own body frame (rad/s), as an IMU reports it */
  twist?(body: number): number[] | undefined
  /** per-joint PD gains (description order; NaN = keep the model's), e.g. the gains a learned policy was trained with */
  setGains?(body: number, kp: Float64Array, kd: Float64Array): void
  /** a camera frame: a camera the model names, or (undefined) a free camera framing the robot; a world behind a process answers later */
  render?(camera?: string, w?: number, h?: number): { w: number, h: number, rgba: Uint8Array } | Promise<{ w: number, h: number, rgba: Uint8Array }>
  /** a named body of the scene (a game piece): where it is (m, world frame) and the scene cell it rests on, if any */
  body?(name: string): { pos: number[], cell: string } | undefined
  safe?(body: number): void
  /** a hardware world's own watchdog: hold the body when no write comes within `seconds` of the last (0 = off) */
  watch?(seconds: number): void | Promise<void>
  /** a remote body's refusal of the last step's move ("" = none): "estop: …" for a latched e-stop, else "refused: …" */
  status?(): string
  /** a remote body's own verbs: "estop [by]", "resume <operator>", "hold"; "" when done, else the reason */
  cmd?(c: string): string | Promise<string>
  remove(body: number): void
  close(): void
}

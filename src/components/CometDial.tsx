"use client";

import type { CSSProperties } from "react";
import "./CometDial.css";

/*
 * Transfer-focused adaptation of the React Bits Comet Dial.
 * Original interaction concept: https://reactbits.dev/micro/comet-dial
 * The transfer screen drives this dial with real WebRTC byte progress.
 */

interface CometDialProps {
  value: number;
  size?: number;
  label?: string;
  accent?: string;
  ink?: string;
  completed?: boolean;
}

const START = 110;
const SWEEP = 320;
const RADIUS = 74;

function pointAt(angle: number): [number, number] {
  const radians = (angle * Math.PI) / 180;
  return [100 + Math.cos(radians) * RADIUS, 100 + Math.sin(radians) * RADIUS];
}

function arcPath(start: number, end: number): string {
  const [x0, y0] = pointAt(start);
  const [x1, y1] = pointAt(end);
  const largeArc = end - start > 180 ? 1 : 0;
  return "M " + x0.toFixed(3) + " " + y0.toFixed(3) +
    " A " + RADIUS + " " + RADIUS + " 0 " + largeArc + " 1 " +
    x1.toFixed(3) + " " + y1.toFixed(3);
}

export default function CometDial({
  value,
  size = 220,
  label = "Transfer progress",
  accent = "var(--accent)",
  ink = "var(--ink)",
  completed = false,
}: CometDialProps) {
  const percentage = Math.min(100, Math.max(0, Math.round(value)));
  const angle = START + (SWEEP * percentage) / 100;
  const head = pointAt(angle);
  const tailStart = Math.max(START, angle - 24);
  const ticks = Array.from({ length: 57 }, (_, index) => {
    const tickAngle = START + (SWEEP * index) / 56;
    const major = index % 5 === 0;
    return {
      angle: tickAngle,
      major,
    };
  });

  const cssVars = {
    "--cd-accent": accent,
    "--cd-ink": ink,
    "--cd-size": size + "px",
    "--cd-ring-circumference": String(2 * Math.PI * 77),
  } as CSSProperties;

  return (
    <div
      className={"comet-dial" + (completed ? " is-complete" : "")}
      style={cssVars}
      role="img"
      aria-label={completed ? label + ", 100 percent" : label + ", " + percentage + " percent"}
    >
      <svg className="comet-dial__svg" viewBox="0 0 200 200" aria-hidden="true">
        <g className="comet-dial__ticks" strokeLinecap="round">
          {ticks.map((tick, index) => (
            <line
              key={index}
              transform={"rotate(" + tick.angle + " 100 100)"}
              x1={tick.major ? 159 : 163}
              x2={166}
              y1={100}
              y2={100}
              strokeWidth={tick.major ? 1.6 : 1}
              opacity={tick.major ? 0.5 : 0.22}
            />
          ))}
        </g>

        <path className="comet-dial__track" d={arcPath(START, START + SWEEP)} />
        <path
          className="comet-dial__progress"
          d={arcPath(START, START + SWEEP)}
          pathLength={100}
          style={{ strokeDasharray: percentage + " 100" }}
        />
        <path
          className="comet-dial__tail"
          d={percentage > 0 ? arcPath(tailStart, angle) : ""}
        />

        <g
          className="comet-dial__head"
          transform={"translate(" + head[0].toFixed(3) + " " + head[1].toFixed(3) + ")"}
          style={{ opacity: percentage > 0 ? 1 : 0 }}
        >
          <circle className="comet-dial__head-glow" r="12" />
          <circle className="comet-dial__head-core" r="4.5" />
        </g>

        <g className="comet-dial__complete-spin">
          <circle className="comet-dial__complete-ring" cx="100" cy="100" r="77" />
          <path
            className="comet-dial__complete-glint"
            d="M 100 23 A 77 77 0 0 1 177 100"
          />
        </g>
        <g className="comet-dial__complete-check">
          <path className="comet-dial__check" d="M 72 102 L 91 121 L 130 79" />
        </g>
      </svg>

      <div className="comet-dial__readout" aria-hidden="true">
        <span>{percentage}</span>
        <small>%</small>
      </div>
    </div>
  );
}

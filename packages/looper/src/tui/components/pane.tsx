// A bordered pane with an optional title embedded in the top border — the Ink
// stand-in for ratatui's `Block::default().borders(Borders::ALL).title(..)`.
// Ink's built-in borders cannot carry a title, so the frame is drawn as text:
// the title keeps the default style while the border takes the given one,
// matching ratatui (border_style colors only the border cells).

import { Box, Text } from "ink";
import React from "react";

export interface PaneProps {
	width: number;
	height: number;
	/** Rendered inside the top border, e.g. " variables ". */
	title?: string;
	borderColor?: string;
	borderBold?: boolean;
	children?: React.ReactNode;
}

export function Pane({
	width,
	height,
	title,
	borderColor,
	borderBold,
	children,
}: PaneProps): React.JSX.Element {
	if (width < 2 || height < 2) {
		return <Box width={Math.max(0, width)} height={Math.max(0, height)} overflow="hidden" />;
	}
	const innerWidth = width - 2;
	const innerHeight = height - 2;
	const shownTitle = title === undefined ? "" : [...title].slice(0, innerWidth).join("");
	const titleWidth = [...shownTitle].length;
	const bars = Array.from({ length: innerHeight }, () => "│").join("\n");

	return (
		<Box flexDirection="column" width={width} height={height}>
			<Text wrap="truncate">
				<Text color={borderColor} bold={borderBold}>
					┌
				</Text>
				{shownTitle === "" ? null : <Text>{shownTitle}</Text>}
				<Text color={borderColor} bold={borderBold}>
					{"─".repeat(Math.max(0, innerWidth - titleWidth))}┐
				</Text>
			</Text>
			{innerHeight > 0 ? (
				<Box flexDirection="row" height={innerHeight}>
					<Text color={borderColor} bold={borderBold}>
						{bars}
					</Text>
					<Box
						flexDirection="column"
						width={innerWidth}
						height={innerHeight}
						overflow="hidden"
					>
						{children}
					</Box>
					<Text color={borderColor} bold={borderBold}>
						{bars}
					</Text>
				</Box>
			) : null}
			<Text wrap="truncate">
				<Text color={borderColor} bold={borderBold}>
					└{"─".repeat(innerWidth)}┘
				</Text>
			</Text>
		</Box>
	);
}

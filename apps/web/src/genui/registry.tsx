import type { ComponentName } from "@eevee/genui";
import type { ComponentType } from "react";
import { Calendar } from "./calendar.tsx";
import { Chart, Sparkline } from "./chart.tsx";
import {
  Alert,
  Badge,
  Code,
  Formula,
  Link,
  List,
  ListItem,
  Progress,
  Stat,
  Text,
  Ticket,
} from "./content.tsx";
import {
  Button,
  Checkbox,
  DatePicker,
  Input,
  NumberInput,
  Select,
  Slider,
  Steps,
  TimePicker,
} from "./controls.tsx";
import { Diff } from "./diff.tsx";
import { Figure, Image } from "./image.tsx";
import { Card, Column, Details, Grid, Row } from "./layout.tsx";
import { Mock, MockBox, MockCol, MockOverlay, MockRow } from "./mock.tsx";
import type { GenuiProps } from "./props.ts";
import { SVG_VIEWS } from "./svg.tsx";
import { Table } from "./table.tsx";
import { Tabs, TabsPanel } from "./tabs.tsx";
import { Timeline } from "./timeline.tsx";

export const REGISTRY = {
  Card,
  Row,
  Column,
  Grid,
  Tabs,
  "Tabs.Panel": TabsPanel,
  Details,
  Text,
  Code,
  Diff,
  Formula,
  Link,
  List,
  "List.Item": ListItem,
  Table,
  Badge,
  Alert,
  Stat,
  Progress,
  Button,
  Select,
  Slider,
  Steps,
  Calendar,
  DatePicker,
  TimePicker,
  Number: NumberInput,
  Checkbox,
  Input,
  Image,
  Figure,
  Sparkline,
  Chart,
  Timeline,
  ...SVG_VIEWS,
  Mock,
  "Mock.Row": MockRow,
  "Mock.Col": MockCol,
  "Mock.Box": MockBox,
  "Mock.Overlay": MockOverlay,
  Ticket,
} satisfies { readonly [Name in ComponentName]: ComponentType<GenuiProps<Name>> };

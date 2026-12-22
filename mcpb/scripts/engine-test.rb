# Offline tests of the measuring engine of the bridge (extension/su_mcp/main.rb), without SketchUp:
#   ruby mcpb/scripts/engine-test.rb
# The bridge source is evaluated inside a module that holds a small stand-in for the SketchUp API (points, vectors,
# faces with loops and shared edges, ray tests against the faces built here), so mt_piece and its helpers run on
# known shapes and the figures can be checked by hand. Everything stays inside SuMcpOffline: the file can also be
# loaded in the Ruby console of a running SketchUp without touching the real bridge or the model.
unless 1.respond_to?(:mm)
  class Numeric
    def mm
      self / 25.4
    end

    def to_mm
      self * 25.4
    end

    def degrees
      self * Math::PI / 180.0
    end
  end
end

module SuMcpOffline
  MAIN = ENV['SU_MCP_MAIN'] || File.expand_path('../../extension/su_mcp/main.rb', File.dirname(__FILE__))

  module Geom
    class Vector3d
      attr_reader :x, :y, :z

      def initialize(x = 0.0, y = 0.0, z = 0.0)
        @x = x.to_f
        @y = y.to_f
        @z = z.to_f
      end

      def length
        Math.sqrt(@x * @x + @y * @y + @z * @z)
      end

      def normalize
        l = length
        l > 0 ? Vector3d.new(@x / l, @y / l, @z / l) : Vector3d.new(0, 0, 0)
      end

      def reverse
        Vector3d.new(-@x, -@y, -@z)
      end

      def cross(o)
        Vector3d.new(@y * o.z - @z * o.y, @z * o.x - @x * o.z, @x * o.y - @y * o.x)
      end

      def dot(o)
        @x * o.x + @y * o.y + @z * o.z
      end

      def transform(_tr)
        self # the transformations of these tests only move
      end
    end

    class Point3d
      attr_reader :x, :y, :z

      def initialize(x = 0.0, y = 0.0, z = 0.0)
        @x = x.to_f
        @y = y.to_f
        @z = z.to_f
      end

      def to_a
        [@x, @y, @z]
      end

      def -(other)
        Vector3d.new(@x - other.x, @y - other.y, @z - other.z)
      end

      def +(other)
        Point3d.new(@x + other.x, @y + other.y, @z + other.z)
      end

      def distance(o)
        (self - o).length
      end

      def offset(vec, dist = nil)
        v = dist ? vec.normalize : vec
        k = dist ? dist.to_f : 1.0
        Point3d.new(@x + v.x * k, @y + v.y * k, @z + v.z * k)
      end

      def transform(tr)
        Point3d.new(@x + tr.dx, @y + tr.dy, @z + tr.dz)
      end

      def project_to_plane(plane)
        a, b, c, d = plane
        k = a * @x + b * @y + c * @z + d
        Point3d.new(@x - a * k, @y - b * k, @z - c * k)
      end
    end

    class Transformation
      attr_reader :dx, :dy, :dz

      def initialize(dx = 0.0, dy = 0.0, dz = 0.0)
        @dx = dx
        @dy = dy
        @dz = dz
      end

      def *(other)
        Transformation.new(@dx + other.dx, @dy + other.dy, @dz + other.dz)
      end

      def inverse
        Transformation.new(-@dx, -@dy, -@dz)
      end

      def to_a
        [1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, @dx, @dy, @dz, 1.0]
      end
    end
  end

  ORIGIN = Geom::Point3d.new(0, 0, 0)
  X_AXIS = Geom::Vector3d.new(1, 0, 0)
  Y_AXIS = Geom::Vector3d.new(0, 1, 0)
  Z_AXIS = Geom::Vector3d.new(0, 0, 1)

  module UI
  end

  module Sketchup
    class Layer
      attr_reader :name

      def initialize(name)
        @name = name
      end

      def visible?
        true
      end
    end
    LAYER0 = Layer.new('Layer0')

    class ComponentInstance
    end

    # What a group or a component is made of (for the commands that read the tree of the model).
    class Definition
      attr_reader :name, :entities, :entityID

      @@ids = 9000
      def initialize(name, entities)
        @name = name
        @entities = entities
        @entityID = (@@ids += 1)
      end

      def group?
        true
      end
    end

    class Group
      attr_reader :name, :layer, :entityID
      attr_accessor :definition, :at

      @@ids = 0
      def initialize(name, tag)
        @name = name
        @layer = tag ? Layer.new(tag) : LAYER0
        @entityID = (@@ids += 1)
      end

      def transformation
        @at ? Geom::Transformation.new(*@at) : Geom::Transformation.new
      end

      def hidden?
        false
      end

      def material
        nil
      end

      def get_attribute(_dict, _key)
        nil
      end
    end

    class Vertex
      attr_reader :position

      def initialize(p)
        @position = p
      end
    end

    class Edge
      attr_reader :start, :end, :faces

      def initialize(a, b)
        @start = a
        @end = b
        @faces = []
        @rev = {}
      end

      def use(face, reversed)
        @faces << face unless @faces.include?(face)
        @rev[face] = reversed
      end

      def reversed_in?(face)
        @rev[face]
      end

      def layer
        LAYER0
      end

      def soft?
        false
      end

      def smooth?
        false
      end

      def hidden?
        false
      end
    end

    class Loop
      attr_reader :vertices, :edges

      def initialize(vertices, edges, outer)
        @vertices = vertices
        @edges = edges
        @outer = outer
      end

      def outer?
        @outer
      end
    end

    class Face
      PointInside = 1
      PointOnVertex = 2
      PointOnEdge = 4
      PointOutside = 16
      attr_reader :loops, :layer

      def initialize(loops)
        @loops = loops
        @layer = LAYER0
      end

      def outer_loop
        @loops[0]
      end

      def vertices
        @loops.map(&:vertices).flatten.uniq
      end

      def edges
        @loops.map(&:edges).flatten.uniq
      end

      def valid?
        true
      end

      def hidden?
        false
      end

      def self.newell(pts)
        nx = ny = nz = 0.0
        pts.each_with_index do |p, i|
          q = pts[(i + 1) % pts.size]
          nx += (p.y - q.y) * (p.z + q.z)
          ny += (p.z - q.z) * (p.x + q.x)
          nz += (p.x - q.x) * (p.y + q.y)
        end
        Geom::Vector3d.new(nx, ny, nz)
      end

      def loop_points(lp)
        lp.vertices.map(&:position)
      end

      def normal
        Face.newell(loop_points(outer_loop)).normalize
      end

      def area(_tr = nil)
        a = Face.newell(loop_points(outer_loop)).length / 2.0
        @loops[1..-1].each { |lp| a -= Face.newell(loop_points(lp)).length / 2.0 }
        a
      end

      def plane
        n = normal
        p = outer_loop.vertices[0].position
        [n.x, n.y, n.z, -(n.x * p.x + n.y * p.y + n.z * p.z)]
      end

      # the two axes to look at the face along its normal
      def flat(p)
        n = normal
        ax = [n.x.abs, n.y.abs, n.z.abs]
        k = ax.index(ax.max)
        c = [p.x, p.y, p.z]
        c.delete_at(k)
        c
      end

      def self.inside2d?(pt, poly)
        x, y = pt
        inside = false
        poly.each_with_index do |a, i|
          b = poly[(i + 1) % poly.size]
          next unless (a[1] > y) != (b[1] > y)
          inside = !inside if x < (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]) + a[0]
        end
        inside
      end

      def contains?(p)
        q = flat(p)
        return false unless Face.inside2d?(q, loop_points(outer_loop).map { |v| flat(v) })
        @loops[1..-1].none? { |lp| Face.inside2d?(q, loop_points(lp).map { |v| flat(v) }) }
      end

      def classify_point(p)
        contains?(p) ? PointInside : PointOutside
      end

      # the triangles of the face: the ears of its outline, cut off one by one (the first one is polygon 1)
      def mesh(_flags = 0)
        pts = loop_points(outer_loop)
        n = normal
        rest = pts.dup
        tris = []
        while rest.size > 3
          m = rest.size
          ear = nil
          m.times do |i|
            a = rest[(i - 1) % m]
            b = rest[i]
            c = rest[(i + 1) % m]
            turn = (b - a).cross(c - b)
            next unless turn.dot(n) > 1e-9
            ctr = Geom::Point3d.new((a.x + b.x + c.x) / 3.0, (a.y + b.y + c.y) / 3.0, (a.z + b.z + c.z) / 3.0)
            next unless contains?(ctr)
            # an ear holds no other corner of the outline
            next if rest.any? { |q| !q.equal?(a) && !q.equal?(b) && !q.equal?(c) && [[a, b], [b, c], [c, a]].all? { |u, v| (v - u).cross(q - u).dot(n) > 1e-9 } }
            ear = i
            tris << [a, b, c]
            break
          end
          break unless ear
          rest.delete_at(ear)
        end
        tris << rest if rest.size == 3
        tris = [pts[0, 3]] if tris.empty?
        Struct.new(:tris) do
          def count_polygons
            tris.size
          end

          def polygon_points_at(i)
            tris[i - 1] || tris[0]
          end
        end.new(tris)
      end
    end

    # The model: every face built in a test, for the ray tests.
    class Model
      attr_reader :world, :entities, :definitions

      def initialize
        @world = []
        @entities = []
        @definitions = []
      end

      def title
        'offline'
      end

      def path
        ''
      end

      def materials
        []
      end

      def layers
        [LAYER0]
      end

      def raytest(ray, _wysiwyg = true)
        o, d = ray
        d = d.normalize
        best = nil
        @world.each do |group, face|
          a, b, c, k = face.plane
          den = a * d.x + b * d.y + c * d.z
          next if den.abs < 1e-9
          t = -(a * o.x + b * o.y + c * o.z + k) / den
          next if t < 1e-6
          p = Geom::Point3d.new(o.x + d.x * t, o.y + d.y * t, o.z + d.z * t)
          next unless face.contains?(p)
          best = [t, p, [group, face]] if best.nil? || t < best[0]
        end
        best ? [best[1], best[2]] : nil
      end
    end
    MODEL = Model.new

    def self.active_model
      MODEL
    end

    def self.read_default(_section, _key, default = nil)
      default
    end

    def self.version
      'offline'
    end

    def self.find_support_file(_name)
      nil
    end
  end

  # A group of faces sharing vertices and edges, built from points in mm.
  class Part
    attr_reader :faces, :group

    def initialize(name, tag)
      @group = Sketchup::Group.new(name, tag)
      @v = {}
      @e = {}
      @faces = []
    end

    def vertex(p)
      key = p.map { |c| (c * 100).round }
      @v[key] ||= Sketchup::Vertex.new(Geom::Point3d.new(p[0] / 25.4, p[1] / 25.4, p[2] / 25.4))
    end

    def ring(pts, outer)
      vs = pts.map { |p| vertex(p) }
      uses = []
      vs.each_with_index do |a, i|
        b = vs[(i + 1) % vs.size]
        key = [a, b].sort_by(&:object_id)
        e = (@e[key] ||= Sketchup::Edge.new(a, b))
        uses << [e, e.start != a]
      end
      [Sketchup::Loop.new(vs, uses.map(&:first), outer), uses]
    end

    def face(pts, holes = [])
      # as in SketchUp, an inner loop runs the other way round than the outer one
      turn = lambda { |poly| Sketchup::Face.newell(poly.map { |p| Geom::Point3d.new(*p) }) }
      n = turn.call(pts)
      holes = holes.map { |h| turn.call(h).dot(n) > 0 ? h.reverse : h }
      rings = [ring(pts, true)] + holes.map { |h| ring(h, false) }
      f = Sketchup::Face.new(rings.map(&:first))
      rings.each { |_lp, uses| uses.each { |e, rev| e.use(f, rev) } }
      @faces << f
      Sketchup::MODEL.world << [@group, f]
      f
    end

    def box(x0, y0, z0, w, d, h)
      x1 = x0 + w
      y1 = y0 + d
      z1 = z0 + h
      face([[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0]])
      face([[x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]])
      face([[x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]])
      face([[x0, y1, z0], [x1, y1, z0], [x1, y1, z1], [x0, y1, z1]])
      face([[x0, y0, z0], [x0, y1, z0], [x0, y1, z1], [x0, y0, z1]])
      face([[x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1]])
      self
    end

    # the faces and edges built so far as one definition; place puts an instance of it into the model
    def definition
      @definition ||= begin
        d = Sketchup::Definition.new(@group.name, @faces + @e.values)
        Sketchup::MODEL.definitions << d
        d
      end
    end

    def place(dx = 0, dy = 0, dz = 0, into = Sketchup::MODEL.entities)
      g = Sketchup::Group.new(@group.name, @group.layer.name == 'Layer0' ? nil : @group.layer.name)
      g.definition = definition
      g.at = [dx / 25.4, dy / 25.4, dz / 25.4]
      into << g
      g
    end

    # an outline in the XZ plane at y0 (with holes), pushed d towards +Y
    def slab(y0, d, outline, holes = [])
      at = lambda { |poly, y| poly.map { |x, z| [x, y, z] } }
      [y0, y0 + d].each { |y| face(at.call(outline, y), holes.map { |h| at.call(h, y) }) }
      ([outline] + holes).each do |poly|
        poly.each_with_index do |(xa, za), i|
          xb, zb = poly[(i + 1) % poly.size]
          face([[xa, y0, za], [xb, y0, zb], [xb, y0 + d, zb], [xa, y0 + d, za]])
        end
      end
      self
    end
  end

  src = File.read(MAIN, encoding: 'UTF-8')
  src = src.sub("require 'sketchup.rb'\n", '')
  cut = src.sub(/^    unless file_loaded\?\(__FILE__\)\n.*?^    end\n/m, '') # no menu, no server
  raise 'the menu block of main.rb was not found' if cut == src
  module_eval(cut, MAIN)
  E = KhuongDoan::SuMcp

  @pass = 0
  @fail = []
  def self.check(name, got, want, tol = 0.005)
    ok = want.is_a?(Numeric) ? (got.is_a?(Numeric) && (got - want).abs <= tol) : got == want
    ok ? @pass += 1 : @fail << "#{name}: got #{got.inspect}, expected #{want.inspect}"
    puts "#{ok ? 'PASS' : 'FAIL'}  #{name}#{ok ? '' : "  -> got #{got.inspect}, expected #{want.inspect}"}"
  end

  def self.ctx(min_ded = 0.0)
    E.mt_ctx({ 'min_deduction_m2' => min_ded, 'opening_codes' => %w[DR WN], 'real_codes' => %w[FL CL WL SK PA] }, 0.5, 600.0)
  end

  # Measure the parts given (each one piece on its own tag) in a fresh takeoff; the accumulators by tag.
  def self.measure(parts, min_ded = 0.0)
    c = ctx(min_ded)
    parts.each { |pt| E.mt_piece(pt.faces, Geom::Transformation.new, pt.group.layer.name, false, c, pt.group, '', pt.group) }
    E.mt_finish_runs(c)
    out = {}
    c['rows'].each { |(tag, _room), a| out[tag] = a }
    out
  end

  def self.fresh
    Sketchup::MODEL.world.clear
  end

  # ---- helpers of the engine
  check('tag_code: "FL-01 Oak floor" is code FL', E.tag_code('FL-01 Oak floor')[0], 'FL')
  check('mt_strip?: a face 12 x 4000 mm is the edge of a board', E.mt_strip?(12.mm * 4000.mm, 2 * (12.mm + 4000.mm)), true)
  check('mt_strip?: a mosaic tile 25 x 25 mm is not', E.mt_strip?(25.mm * 25.mm, 100.mm), false)

  # ---- boards and solids
  fresh
  r = measure([Part.new('floor', 'FL-01 T').box(0, 0, -12, 4000, 5000, 12)])['FL-01 T']
  check('floor board 4000 x 5000 x 12: 20.00 looking up', r['up'], 20.0)
  check('floor board: its 12 mm edges are not sides', r['box_low'] + r['box_tall'] + r['rise_up'], 0.0)
  check('floor board: plan area 20.00 (the measure of 1.5)', r['plan'], 20.0)

  # ---- single skins with a tall upright face (audit of 1.6.0, finding 1)
  fresh
  l = Part.new('L bulkhead', 'CL-21 T')
  l.face([[0, 0, 2300], [4000, 0, 2300], [4000, 0, 2700], [0, 0, 2700]])
  l.face([[0, 0, 2300], [4000, 0, 2300], [4000, 300, 2300], [0, 300, 2300]])
  pl = Part.new('platform skin', 'FL-21 T')
  pl.face([[0, 5000, 0], [2000, 5000, 0], [2000, 5000, 450], [0, 5000, 450]])
  pl.face([[0, 5000, 450], [2000, 5000, 450], [2000, 5300, 450], [0, 5300, 450]])
  r = measure([l, pl])
  a = r['CL-21 T']
  check('bulkhead as an L skin: soffit 1.20', a['down'], 1.2)
  check('bulkhead as an L skin: fascia 1.60 once (as an upright board, not also as a drop)', a['wall'] + a['rise_down'] + a['box_low'] + a['box_tall'], 1.6)
  a = r['FL-21 T']
  check('platform as a skin: top 0.60 + front 0.90 = 1.50', a['up'] + a['wall'] + a['rise_up'] + a['box_low'], 1.5)

  # ---- an open segmented wall is one surface (finding 2)
  fresh
  bay = Part.new('bay', 'WL-21 T')
  dx = 600 * Math.cos(30 * Math::PI / 180)
  [[0, 300, dx, 0], [dx, 0, dx + 2000, 0], [dx + 2000, 0, 2 * dx + 2000, 300]].each do |xa, ya, xb, yb|
    bay.face([[xa, ya, 0], [xb, yb, 0], [xb, yb, 2700], [xa, ya, 2700]])
  end
  a = measure([bay])['WL-21 T']
  check('splayed bay as one skin: 3.2 x 2.7 = 8.64', a['wall'], 8.64)
  check('splayed bay: nothing added as reveals, not reported as halved', [a['reveal'].round(3), a['not_straight'].size], [0.0, 0])

  # ---- exposed sides (findings 3 and 4)
  fresh
  bulk = Part.new('bulkhead', 'CL-23 T').box(0, 0, 2400, 4000, 300, 300)
  Part.new('floor', 'FL-29 T').box(0, 300, -12, 4000, 3000, 12)
  Part.new('shell', 'EX-21 T').face([[0, 3300, 0], [0, 3300, 2700], [4000, 3300, 2700], [4000, 3300, 0]]) # looks away from the room
  a = measure([bulk])['CL-23 T']
  check('box bulkhead over a floor, facing a wall drawn inside out: underside 1.20', a['down'], 1.2)
  check('box bulkhead: the one side over the floor counts, 1.20', a['box_low'] + a['box_tall'], 1.2)
  fresh
  a = measure([Part.new('bulkhead', 'CL-23 T').box(0, 0, 2400, 4000, 300, 300)])['CL-23 T']
  check('box bulkhead with no floor below: no side looks into a room', a['box_low'] + a['box_tall'], 0.0)
  fresh
  thick = Part.new('thick floor', 'FL-24 T').box(0, 0, 0, 4000, 3000, 50)
  Part.new('slab', 'EX-22 T').box(-500, -500, -200, 5000, 4000, 200)
  a = measure([thick])['FL-24 T']
  check('floor finish 50 thick on a larger slab: 12.00, its edges are not steps', a['up'] + a['box_low'] + a['rise_up'], 12.0)
  fresh
  low = Part.new('low platform', 'FL-25 T').box(1000, 1000, 0, 1000, 1000, 80)
  Part.new('floor', 'FL-26 T').box(0, 0, -12, 3000, 3000, 12)
  a = measure([low])['FL-25 T']
  check('platform 80 high on a floor finish: 1.00 + 4 x 0.08 = 1.32', a['up'] + a['box_low'], 1.32)
  fresh
  high = Part.new('platform', 'FL-14 T').box(1500, 1500, 0, 1000, 1000, 300)
  Part.new('slab', 'EX-23 T').box(0, 0, -200, 4000, 5000, 200)
  a = measure([high])['FL-14 T']
  check('platform 300 high over bare structure: its fronts count all the same, 1.00 + 1.20', a['up'] + a['box_low'], 2.2)

  # ---- openings and the deduction threshold
  fresh
  wall = Part.new('wall', 'WL-12 T').slab(0, 10, [[0, 0], [1000, 0], [1000, 2100], [1900, 2100], [1900, 0], [4000, 0], [4000, 2700], [0, 2700]],
                                          [[[2500, 1000], [2900, 1000], [2900, 1500], [2500, 1500]]])
  quarter = Part.new('wall', 'WL-22 T').slab(5000, 10, [[0, 0], [2000, 0], [2000, 2700], [0, 2700]], [[[500, 1000], [1000, 1000], [1000, 1500], [500, 1500]]])
  r = measure([wall, quarter], 0.25)
  a = r['WL-12 T']
  check('wall with a door notch and a hole: one side 8.71', a['wall'], 8.71)
  check('wall: 2 openings, 2.09 m2', [a['ow_n'], a['ow_a'].round(2)], [2, 2.09])
  check('wall: the 0.20 m2 hole is under the 0.25 threshold', [a['ow_sn'], a['ow_sa'].round(2)], [1, 0.2])
  a = r['WL-22 T']
  check('an opening of exactly 0.25 m2 is not under the threshold', [a['ow_n'], a['ow_sn']], [1, 0])

  # ---- a wall skin with a niche: its sides are reveals, the niche is not an opening
  fresh
  niche = Part.new('niche wall', 'WL-11 T')
  hole = [[1000, 0, 600], [2000, 0, 600], [2000, 0, 2100], [1000, 0, 2100]]
  niche.face([[0, 0, 0], [4000, 0, 0], [4000, 0, 2700], [0, 0, 2700]], [hole])
  niche.face(hole.map { |x, _y, z| [x, 250, z] })
  hole.each_with_index do |(xa, _ya, za), i|
    xb, _yb, zb = hole[(i + 1) % 4]
    niche.face([[xa, 0, za], [xb, 0, zb], [xb, 250, zb], [xa, 250, za]])
  end
  a = measure([niche])['WL-11 T']
  check('wall skin with a niche 1000 x 1500: 10.80 on its face', a['wall'], 10.8)
  check('niche: its four sides 250 deep are reveals, 1.25', a['reveal'], 1.25)
  check('niche: not an opening', a['ow_n'], 0)

  # ---- a casing wrapped round a column
  fresh
  col = Part.new('casing', 'WL-16 T')
  [[0, 0, 400, 0], [400, 0, 400, 400], [400, 400, 0, 400], [0, 400, 0, 0]].each do |xa, ya, xb, yb|
    col.face([[xa, ya, 0], [xb, yb, 0], [xb, yb, 2700], [xa, ya, 2700]])
  end
  a = measure([col])['WL-16 T']
  check('casing round a column 400 x 400: every face once, 4.32', a['wall'], 4.32)
  check('casing: reported as a wrapped surface', a['wrapped'].size, 1)

  # ---- a stepped ceiling as a single skin
  fresh
  skin = Part.new('stepped ceiling', 'CL-11 T')
  inner = [[600, 600], [3400, 600], [3400, 4400], [600, 4400]]
  skin.face([[0, 0, 2500], [4000, 0, 2500], [4000, 5000, 2500], [0, 5000, 2500]], [inner.map { |x, y| [x, y, 2500] }])
  skin.face(inner.reverse.map { |x, y| [x, y, 2800] }) # drawn the other way round
  inner.each_with_index do |(xa, ya), i|
    xb, yb = inner[(i + 1) % 4]
    skin.face([[xa, ya, 2500], [xb, yb, 2500], [xb, yb, 2800], [xa, ya, 2800]])
  end
  a = measure([skin])['CL-11 T']
  check('stepped ceiling as a skin: 20.00 flat', a['down'], 20.0)
  check('stepped ceiling: drops 13.2 m x 0.3 = 3.96', a['rise_down'], 3.96)

  # ---- lengths
  fresh
  nib = Part.new('nib', 'SK-21 T').box(0, 0, 0, 60, 12, 80)
  raked = Part.new('raked', 'SK-11 T').slab(1000, 12, [[0, 0], [4000, 2500], [4000, 2580], [0, 80]])
  run = Part.new('run', 'SK-31 T').box(0, 3000, 0, 3000, 12, 80)
  r = measure([nib, raked, run])
  check('skirting nib 60 long, 80 high: 0.06 m', r['SK-21 T']['length'], 0.06, 0.001)
  check('skirting up a stair (4000 going, 2500 rise): 4.72 m along the slope', r['SK-11 T']['length'], 4.717, 0.005)
  check('straight skirting 3000: 3.00 m', r['SK-31 T']['length'], 3.0, 0.001)

  # ---- a strip narrower than 30 mm that is the whole piece: its widest side is the surface
  fresh
  thr = Part.new('threshold', 'FL-27 T').box(0, 0, 0, 2000, 25, 10)
  Part.new('floor', 'FL-28 T').box(-500, -500, -12, 3000, 1000, 12)
  slat = Part.new('slat', 'WL-31 T').box(0, 5000, 0, 25, 12, 3000)
  r = measure([thr, slat])
  a = r['FL-27 T']
  check('threshold strip 2000 x 25 on a finished floor: 0.05, its edges are not steps', a['up'] + a['box_low'] + a['rise_up'], 0.05, 0.001)
  a = r['WL-31 T']
  check('wall slat 3000 x 25 x 12: one face, 0.075, its 12 mm edges are not reveals', a['wall'] + a['reveal'], 0.075, 0.001)

  # ---- review of 1.7.0
  fresh
  r = measure([Part.new('jamb trim', 'SK-41 T').box(0, 0, 0, 80, 12, 2100)])
  check('a trim on a skirting tag running up a jamb: 2.10 m, its longest size', r['SK-41 T']['length'], 2.1, 0.001)
  fresh
  shell = Part.new('curved shell', 'WL-41 T') # a panel 10 thick splayed in three parts, drawn as a solid without its underside
  front = [[0, 300], [dx, 0], [dx + 2000, 0], [2 * dx + 2000, 300]]
  ring = front + front.reverse.map { |x, y| [x, y + 10] }
  shell.face(ring.map { |x, y| [x, y, 2700] })
  ring.each_with_index do |(xa, ya), i|
    xb, yb = ring[(i + 1) % ring.size]
    shell.face([[xa, ya, 0], [xb, yb, 0], [xb, yb, 2700], [xa, ya, 2700]])
  end
  a = measure([shell])['WL-41 T']
  check('segmented wall panel as an open solid: one side, 3200 x 2700 = 8.64, nothing approximate', [a['wall'].round(3), a['not_straight'].size, a['not_thin'].size], [8.64, 0, 0])
  fresh
  raft = Part.new('raft', 'CL-41 T').box(0, 0, 2400, 3000, 2000, 80)
  Part.new('floor', 'XX floor').box(-1000, -1000, -12, 5000, 4000, 12)
  a = measure([raft])['CL-41 T']
  check('ceiling raft 80 thick over a floor without an FL tag: its edges count, 6.00 + 0.80', a['down'] + a['box_low'], 6.8)
  fresh
  low = Part.new('low platform', 'FL-25 T').box(1000, 1000, 0, 1000, 1000, 80)
  Part.new('floor', 'FL-26 T').box(0, 0, -12, 3000, 3000, 12)
  Part.new('rug', 'FN-09 T').box(0, 0, 0, 3000, 3000, 5)
  a = measure([low])['FL-25 T']
  check('platform 80 high on a floor finish under furniture: still 1.32', a['up'] + a['box_low'], 1.32)
  fresh
  bulk = Part.new('bulkhead', 'CL-23 T').box(0, 0, 2400, 4000, 300, 300)
  Part.new('floor', 'FL-29 T').box(-4000, -1000, -12, 12000, 3000, 12)
  Part.new('partition', 'PA-01 T').box(4000, 0, 0, 3000, 300, 2700) # a solid in line with the bulkhead, against its end
  a = measure([bulk])['CL-23 T']
  check('box bulkhead with a long solid against one end: that end is hidden (1.20 + 2 long sides 2.40 + the free end 0.09)',
        a['down'] + a['box_low'] + a['box_tall'], 3.69)

  # ---- plan_symbols: the tree and the meshes the server reads (nothing is changed)
  fresh
  Sketchup::MODEL.entities.clear
  Sketchup::MODEL.definitions.clear
  desk = Part.new('Desk', nil).box(0, 0, 0, 1000, 500, 700)
  desk.place(0, 0, 0)
  desk.place(2000, 300, 0)
  ell = Part.new('L top', 'FN-01 Desk')
  ell.face([[0, 0, 750], [1600, 0, 750], [1600, 700, 750], [700, 700, 750], [700, 1600, 750], [0, 1600, 750]])
  holder = Sketchup::Definition.new('Room', [])
  Sketchup::MODEL.definitions << holder
  ell.place(100, 100, 0, holder.entities)
  room = Sketchup::Group.new('Room', nil)
  room.definition = holder
  Sketchup::MODEL.entities << room
  t = E.cmd_plan_tree({})
  d0 = t['defs'][0]
  check('plan_tree: a definition used twice is listed once, with two instances at the top', [t['defs'].size, t['roots'].size, t['roots'].map { |k| k['def'] }], [3, 3, [0, 0, 1]])
  check('plan_tree: the box 1000 x 500 x 700 has 6 faces, 12 edges and its own box in mm', [d0['nf'], d0['ne'], d0['ob']], [6, 12, [0.0, 0.0, 0.0, 1000.0, 500.0, 700.0]])
  check('plan_tree: the moments count each edge end (24) and sum x (12000)', [d0['m'][0], d0['m'][1]], [24.0, 12_000.0])
  check('plan_tree: the second instance stands at 2000, 300, 0 with unit axes', t['roots'][1]['t'], [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 2000.0, 300.0, 0.0])
  kid = t['defs'][1]['kids'][0]
  check('plan_tree: the child of the room keeps its name, its tag and its place', [kid['name'], kid['tag'], kid['t'][9, 3], t['defs'][kid['def']]['nf']], ['L top', 'FN-01 Desk', [100.0, 100.0, 0.0], 1])
  g = E.cmd_plan_geometry('defs' => [d0['ref']])['geo'][d0['ref'].to_s]
  check('plan_geometry: 8 points, 12 triangles (2 a face), 12 edges each between two faces',
        [g['p'].size / 3, g['t'].size / 3, g['f'], g['e'].size / 5, g['e'].each_slice(5).all? { |e| e[3] >= 0 && e[4] >= 0 && e[3] != e[4] }],
        [8, 12, [2] * 6, 12, true])
  le = t['defs'][kid['def']]
  gl = E.cmd_plan_geometry('defs' => [le['ref']])['geo'][le['ref'].to_s]
  area = gl['t'].each_slice(3).inject(0.0) do |sum, (a, b, c)|
    pa, pb, pc = [a, b, c].map { |i| gl['p'][i * 3, 3] }
    sum + ((pb[0] - pa[0]) * (pc[1] - pa[1]) - (pb[1] - pa[1]) * (pc[0] - pa[0])).abs / 2.0
  end
  check('plan_geometry: the L-shaped top is 4 triangles of 1.75 m2 in all, its 6 edges have one face', [gl['f'], (area / 1e6).round(3), gl['e'].each_slice(5).map { |e| e[4] }.uniq], [[4], 1.75, [-1]])
  ts = E.cmd_plan_tree('entity_ids' => [room.entityID])
  check('plan_tree: with entity_ids the whole model is still sent, with the ids asked for', [ts['roots'].size, ts['scope']], [3, [room.entityID]])
  check('plan_geometry: an unknown definition is refused', (E.cmd_plan_geometry('defs' => [1]) rescue 'refused'), 'refused')
  # 1.10: the meshes are read with the tree, but for the ones the server has; the mark of a definition follows its mesh
  E.plan_forget
  tm = E.cmd_plan_tree('mesh' => true)
  check('plan_tree with mesh: the tree is the same', tm['defs'].map { |d| [d['ref'], d['nf'], d['ne'], d['ob'], d['m'], d['k']] }, t['defs'].map { |d| [d['ref'], d['nf'], d['ne'], d['ob'], d['m'], d['k']] })
  check('plan_geometry after it: the same mesh as when it is read alone', E.cmd_plan_geometry('defs' => [d0['ref'], le['ref']])['geo'].values, [g, gl])
  E.plan_forget
  E.cmd_plan_tree('mesh' => true, 'have' => ["#{d0['ref']}:#{d0['k']}"])
  kept = E.instance_variable_get(:@plan_kept)[1].keys
  check('plan_tree with have: a mesh the server has is not read again', [kept.include?(d0['ref']), kept.include?(le['ref'])], [false, true])
  fresh
  wide = Part.new('Desk', nil).box(0, 0, 0, 1001, 500, 700)
  wide.place(0, 0, 0)
  dw = E.cmd_plan_tree({})['defs'].find { |d| d['nf'] == 6 && d['ob'][3] == 1001.0 }
  check('plan_tree: another width gives another mark', dw['k'] == d0['k'], false)
  dent = Part.new('Dent', nil)
  dent.face([[0, 0, 0], [1000, 0, 0], [500, 200, 0], [0, 1000, 0]]) # four corners, one of them turned inwards
  dent.face([[0, 0, 500], [1000, 0, 500], [1000, 1000, 500], [500, 1000, 500], [0, 1000, 500]]) # five, one on a straight side
  dent.place(5000, 0, 0)
  dd = E.cmd_plan_tree({})['defs'].find { |d| d['nf'] == 2 }
  gd = E.cmd_plan_geometry('defs' => [dd['ref']])['geo'][dd['ref'].to_s]
  k = -1
  areas = gd['f'].map do |n|
    Array.new(n) do
      pa, pb, pc = gd['t'][(k += 1) * 3, 3].map { |i| gd['p'][i * 3, 3] }
      ((pb[0] - pa[0]) * (pc[1] - pa[1]) - (pb[1] - pa[1]) * (pc[0] - pa[0])).abs / 2.0
    end.inject(:+).round
  end
  check('plan_geometry: a face with a corner turned inwards keeps its area, so does one with a point on a straight side', areas, [350_000, 1_000_000])
  wall = Part.new('Wall with a door', nil)
  wall.face([[0, 0, 0], [4000, 0, 0], [4000, 0, 2800], [0, 0, 2800]])
  cut_face = wall.faces[0]
  def cut_face.area(_tr = nil) # as when a glued component cuts an opening: the corners stay, the area is less
    super - 900 * 2100 / 645.16
  end
  def cut_face.mesh(_flags = 0)
    @meshed = true
    super
  end
  wall.place(0, 9000, 0)
  dc = E.cmd_plan_tree({})['defs'].find { |d| d['nf'] == 1 && d['ob'] && d['ob'][3] == 4000.0 }
  E.cmd_plan_geometry('defs' => [dc['ref']])
  check('plan_geometry: a wall with an opening cut by a glued door is read with Face#mesh', cut_face.instance_variable_get(:@meshed), true)
  ell.faces.each { |f| Sketchup::MODEL.entities << f }
  top = E.cmd_plan_tree({})['top']
  check('plan_tree: what lies outside any group is sent as ref 0', [top['ref'], top['nf']], [0, 1])
  check('plan_geometry: ref 0 is the mesh of what lies outside any group', E.cmd_plan_geometry('defs' => [0])['geo']['0']['f'], [4])

  # the mark also follows what the edges do not tell, and nothing is read while a group is open
  flat = lambda do |dx, dy|
    fresh
    q = Part.new('Flat', nil)
    q.face([[dx, dy, 0], [dx + 700, dy, 0], [dx + 700, dy + 900, 0], [dx, dy + 900, 0]])
    q.place(0, 0, 0)
    E.plan_forget
    E.cmd_plan_tree({})['defs'].map { |d| d['k'] }.last
  end
  check('plan_tree: a flat piece drawn 300, -100 further has another mark', flat.call(0, 0) == flat.call(300, -100), false)
  fresh
  host = Part.new('Wall and window', nil).box(0, 0, 0, 4000, 200, 2800)
  pane = Part.new('Window', nil).box(0, 0, 0, 900, 50, 1200)
  glued = pane.place(1000, 0, 900, host.definition.entities)
  host.place(0, 0, 0)
  def glued.glued_to
    true
  end
  E.plan_forget
  k0 = E.cmd_plan_tree({})['defs'].find { |d| d['name'] == 'Wall and window' }['k']
  glued.at = [1500 / 25.4, 0.0, 900 / 25.4]
  E.plan_forget
  k1 = E.cmd_plan_tree({})['defs'].find { |d| d['name'] == 'Wall and window' }['k']
  check('plan_tree: a window glued to a wall and moved gives the wall another mark', k0 == k1, false)
  wref = E.cmd_plan_tree({})['defs'][0]
  check('plan_geometry: the mesh carries the mark of the tree', E.cmd_plan_geometry('defs' => [wref['ref']])['geo'][wref['ref'].to_s]['k'], wref['k'])
  def (Sketchup::MODEL).active_path
    [1]
  end
  refused = [-> { E.cmd_plan_tree({}) }, -> { E.cmd_plan_geometry('defs' => [wref['ref']]) }, -> { E.cmd_export_web_walk('folder' => '/nowhere/at/all') }].map do |f|
    begin
      f.call
      'read'
    rescue ArgumentError => e
      e.message[/open for editing/]
    end
  end
  check('nothing is read while a group is open for editing (tree, meshes, web walk)', refused, ['open for editing'] * 3)
  def (Sketchup::MODEL).active_path
    nil
  end

  # ---- 1.10 walls that turn, drawn as solids
  # a closed outline of the plan (mm), pushed up; windows: [side of the outline, side opposite, from, to, sill, head]
  prism = lambda do |name, tag, outline, h, holes = []|
    pt = Part.new(name, tag)
    m = outline.size
    cut = {}
    holes.each do |i, j, f0, f1, z0, z1|
      at = lambda { |k, f| pa = outline[k]; pb = outline[(k + 1) % m]; [pa[0] + f * (pb[0] - pa[0]), pa[1] + f * (pb[1] - pa[1])] }
      # the opposite side runs the other way
      a0, a1, b0, b1 = at.call(i, f0), at.call(i, f1), at.call(j, 1 - f0), at.call(j, 1 - f1)
      cut[i] = [[*a0, z0], [*a1, z0], [*a1, z1], [*a0, z1]]
      cut[j] = [[*b0, z0], [*b1, z0], [*b1, z1], [*b0, z1]]
      pt.face([[*a0, z0], [*b0, z0], [*b0, z1], [*a0, z1]])
      pt.face([[*a1, z0], [*b1, z0], [*b1, z1], [*a1, z1]])
      pt.face([[*a0, z0], [*a1, z0], [*b1, z0], [*b0, z0]])
      pt.face([[*a0, z1], [*a1, z1], [*b1, z1], [*b0, z1]])
    end
    [0, h].each { |z| pt.face(outline.map { |x, y| [x, y, z] }) }
    m.times do |i|
      pa = outline[i]
      pb = outline[(i + 1) % m]
      pt.face([[*pa, 0], [*pb, 0], [*pb, h], [*pa, h]], cut[i] ? [cut[i]] : [])
    end
    pt
  end
  arc = lambda { |r, n, turn| (0..n).map { |i| w = turn * i / n; [r * Math.cos(w), r * Math.sin(w)] } }
  quarter = Math::PI / 2
  curved = arc.call(2100, 12, quarter) + arc.call(2000, 12, quarter).reverse
  side = lambda { |r| 2 * r * Math.sin(quarter / 24) * 12 * 2.7 / 1000 }
  fresh
  a = measure([prism.call('curved wall', 'PA-51 T', curved, 2700)])['PA-51 T']
  check('curved partition as a solid (a quarter circle, 100 thick): the mean of its two sides', a['wall'], (side.call(2100) + side.call(2000)) / 2, 0.001)
  check('... and it is no longer reported as not thin or approximate', [a['not_thin'].size, a['not_straight'].size], [0, 0])
  fresh
  Part.new('floor inside', 'FL-51 T').face([[0, 0, 0]] + arc.call(1999, 12, quarter).map { |x, y| [x, y, 0] })
  a = measure([prism.call('curved finish', 'WL-51 T', curved, 2700)])['WL-51 T']
  check('curved wall finish: the side that looks into the room', a['wall'], side.call(2000), 0.001)
  fresh
  a = measure([prism.call('curved wall, window', 'PA-52 T', curved, 2700, [[5, 19, 0.25, 0.75, 900, 2100]])])['PA-52 T']
  cut = (2 * 2100 * Math.sin(quarter / 24) + 2 * 2000 * Math.sin(quarter / 24)) / 2 * 0.5 * 1.2 / 1000
  check('curved partition with a window: the window is deducted', a['wall'], (side.call(2100) + side.call(2000)) / 2 - cut, 0.001)
  fresh
  ell = [[0, 0], [4000, 0], [4000, 100], [100, 100], [100, 3000], [0, 3000]]
  a = measure([prism.call('corner', 'PA-53 T', ell, 2700)])['PA-53 T']
  check('a corner of two walls as one solid: (7.00 + 6.80) / 2 x 2.70 = 18.63', a['wall'], 18.63, 0.001)
  fresh
  ring = Part.new('ring', 'PA-54 T')
  outer = arc.call(1500, 24, 2 * Math::PI)[0...-1]
  inner = arc.call(1400, 24, 2 * Math::PI)[0...-1]
  [0, 2700].each { |z| ring.face(outer.map { |x, y| [x, y, z] }, [inner.map { |x, y| [x, y, z] }]) }
  [outer, inner].each { |l| l.each_with_index { |(xa, ya), i| xb, yb = l[(i + 1) % l.size]; ring.face([[xa, ya, 0], [xb, yb, 0], [xb, yb, 2700], [xa, ya, 2700]]) } }
  a = measure([ring])['PA-54 T']
  check('a round room as one solid: the mean of the outer and the inner side', a['wall'], 2 * 1450 * Math.sin(Math::PI / 24) * 24 * 2.7 / 1000, 0.001)
  fresh
  r = measure([Part.new('column', 'PA-55 T').box(0, 0, 0, 400, 400, 2700), Part.new('block', 'PA-56 T').box(5000, 0, 0, 3000, 4000, 2700),
               prism.call('octagon', 'PA-57 T', arc.call(300, 8, 2 * Math::PI)[0...-1].map { |x, y| [x + 9000, y] }, 2700)])
  check('a column, a whole room drawn as one block and an eight-sided post are still reported, not measured', %w[PA-55 PA-56 PA-57].map { |t| x = r["#{t} T"]; [x['wall'].round(2), x['not_thin'].size] }, [[0.0, 1]] * 3)

  # what the review of 1.10 found
  fresh
  a = measure([prism.call('corner, window', 'PA-58 T', ell, 2700, [[0, 2, 0.4, 0.5, 1000, 1500]])], 0.25)['PA-58 T']
  check('a corner with a small opening: it is deducted, listed and known as smaller than min_deduction', [a['ow_n'], a['ow_sn'], a['ow_sa'].round(3) > 0.19 && a['ow_sa'].round(3) < 0.21], [1, 1, true])
  fresh
  c = ctx
  pt = prism.call('corner, no opening', 'PA-59 T', ell, 2700)
  E.mt_piece(pt.faces, Geom::Transformation.new, 'PA-59 T', false, c, pt.group, '', pt.group)
  c['doors'] << { 'c' => Geom::Point3d.new(2000 / 25.4, 50 / 25.4, 1050 / 25.4), 'id' => 7, 'name' => 'Door', 'tag' => 'DR-01 T' }
  E.mt_uncut(c)
  check('a corner that is not cut where a door stands is reported', c['rows'][['PA-59 T', '']]['uncut_n'], 1)
  fresh
  Part.new('floor under', 'FL-59 T').box(-3000, -3000, -12, 12_000, 12_000, 12)
  drop = Part.new('dropped box', 'CL-59 T')
  l2 = [[0, 0], [4000, 0], [4000, 150], [150, 150], [150, 3000], [0, 3000]]
  [2400, 2700].each { |z| drop.face(l2.map { |x, y| [x, y, z] }) }
  l2.each_with_index { |(xa, ya), i| xb, yb = l2[(i + 1) % 6]; drop.face([[xa, ya, 2400], [xb, yb, 2400], [xb, yb, 2700], [xa, ya, 2700]]) }
  a = measure([drop])['CL-59 T']
  check('a dropped ceiling box that turns keeps its underside and all its drops: 1.0275 + 14.00 x 0.30 = 5.2275', [a['wall'], (a['down'] + a['rise_down'] + a['box_low'] + a['box_tall']).round(4)], [0.0, 5.2275])
  fresh
  half = Part.new('half wall, a skin', 'WL-59 T')
  half.face(ell.map { |x, y| [x, y, 1100] })
  ell.each_with_index { |(xa, ya), i| xb, yb = ell[(i + 1) % 6]; half.face([[xa, ya, 0], [xb, yb, 0], [xb, yb, 1100], [xa, ya, 1100]]) }
  a = measure([half])['WL-59 T']
  check('a finish on both sides of a half wall that turns is counted on both: 14.00 x 1.10 = 15.40', a['wall'], 15.4, 0.001)

  # a curved wall 100 thick (a quarter circle, inner radius r, n parts), an opening from part f0 to part f1 of the way;
  # back: how deep a niche in the inner side is (nil: the opening goes through)
  bow = lambda do |name, r, n, f0, f1, z0, z1, h, back = nil|
    pt = Part.new(name, "#{name} T")
    on = lambda { |rad| (0..n).map { |i| w = Math::PI / 2 * i / n; [rad * Math.cos(w), rad * Math.sin(w)] } }
    mix = lambda { |l, f| i = [f.floor, n - 1].min; [0, 1].map { |q| l[i][q] + (f - i) * (l[i + 1][q] - l[i][q]) } }
    outer, inner = on.call(r + 100), on.call(r)
    far = back ? on.call(r + back) : outer
    [0, h].each { |z| pt.face((outer + inner.reverse).map { |x, y| [x, y, z] }) }
    [0, n].each { |i| pt.face([[*outer[i], 0], [*outer[i], h], [*inner[i], h], [*inner[i], 0]]) }
    [outer, inner].each do |l|
      n.times do |i|
        a, b, s, e = [*l[i], 0], [*l[i + 1], 0], [f0, i].max, [f1, i + 1].min
        if s >= e || (back && l.equal?(outer))
          pt.face([a, b, [*l[i + 1], h], [*l[i], h]])
        else
          p, q = mix.call(l, s), mix.call(l, e)
          if s > i && e < i + 1
            pt.face([a, b, [*b[0, 2], h], [*a[0, 2], h]], [[[*p, z0], [*q, z0], [*q, z1], [*p, z1]]])
          elsif s <= i && e >= i + 1
            pt.face([a, b, [*b[0, 2], z0], [*a[0, 2], z0]])
            pt.face([[*a[0, 2], z1], [*b[0, 2], z1], [*b[0, 2], h], [*a[0, 2], h]])
          elsif s > i
            pt.face([a, b, [*b[0, 2], z0], [*p, z0], [*p, z1], [*b[0, 2], z1], [*b[0, 2], h], [*a[0, 2], h]])
          else
            pt.face([a, b, [*b[0, 2], h], [*a[0, 2], h], [*a[0, 2], z1], [*q, z1], [*q, z0], [*a[0, 2], z0]])
          end
        end
      end
    end
    cuts = [f0] + (0..n).select { |i| i > f0 && i < f1 } + [f1]
    cuts.each_cons(2) do |s, e|
      [z0, z1].each { |z| pt.face([[*mix.call(far, s), z], [*mix.call(far, e), z], [*mix.call(inner, e), z], [*mix.call(inner, s), z]]) }
      pt.face([[*mix.call(far, s), z0], [*mix.call(far, e), z0], [*mix.call(far, e), z1], [*mix.call(far, s), z1]]) if back
    end
    [f0, f1].each { |s| pt.face([[*mix.call(far, s), z0], [*mix.call(far, s), z1], [*mix.call(inner, s), z1], [*mix.call(inner, s), z0]]) }
    pt
  end
  long = lambda { |rad, n, parts| 2 * rad * Math.sin(Math::PI / 4 / n) * parts / 1000 }
  fresh
  a = measure([bow.call('PA-61', 3000, 12, 3.5, 6.5, 900, 2100, 2700)], 0.5)['PA-61 T']
  check('a window over four parts of a curved wall is one opening, not four small ones', [a['ow_n'], a['ow_sn'], a['ow_a'].round(3)], [1, 0, ((long.call(3000, 12, 3) + long.call(3100, 12, 3)) / 2 * 1.2).round(3)])
  check('... and is deducted', a['wall'], (long.call(3000, 12, 12) + long.call(3100, 12, 12)) / 2 * 2.7 - a['ow_a'], 0.001)
  fresh
  a = measure([bow.call('PA-62', 3000, 12, 3.5, 6.5, 900, 2100, 2700, 60)], 0.5)['PA-62 T']
  check('a niche in a curved wall is not an opening', a['ow_n'], 0)
  # the finish of a room of 4 x 3 m as one ring of 12 mm board
  hoop = lambda do |name, holes|
    pt = Part.new(name, "#{name} T")
    o = [[0, 0], [4000, 0], [4000, 3000], [0, 3000]]
    i = [[12, 12], [3988, 12], [3988, 2988], [12, 2988]]
    [0, 2700].each { |z| pt.face(o.map { |x, y| [x, y, z] }, [i.map { |x, y| [x, y, z] }]) }
    at = lambda { |x, c| [[x, c[0], c[2]], [x, c[1], c[2]], [x, c[1], c[3]], [x, c[0], c[3]]] }
    [[o, 0], [i, 12]].each { |l, x| 4.times { |k| p, q = l[k], l[(k + 1) % 4]; pt.face([[*p, 0], [*q, 0], [*q, 2700], [*p, 2700]], k == 3 ? holes.map { |c| at.call(x, c) } : []) } }
    holes.each { |c| p, q = at.call(0, c), at.call(12, c); 4.times { |k| j = (k + 1) % 4; pt.face([p[k], p[j], q[j], q[k]]) } }
    pt
  end
  fresh
  a = measure([hoop.call('WL-63', [[900, 2100, 900, 2400], [2300, 2700, 2000, 2400]])], 0.25)['WL-63 T']
  check('the finish of a room as one ring: its window and its vent are openings, though the far wall lies behind them', [a['ow_n'], a['ow_sn'], a['ow_a'].round(3)], [2, 1, 1.96])
  # the same ring with a doorway: the lower border goes round it
  fresh
  pt = Part.new('ring with a doorway', 'WL-64 T')
  o = [[0, 0], [4000, 0], [4000, 3000], [0, 3000]]
  i = [[12, 12], [3988, 12], [3988, 2988], [12, 2988]]
  pt.face(o.map { |x, y| [x, y, 2700] }, [i.map { |x, y| [x, y, 2700] }])
  pt.face([[0, 1000, 0], [0, 0, 0], [4000, 0, 0], [4000, 3000, 0], [0, 3000, 0], [0, 1900, 0], [12, 1900, 0], [12, 2988, 0], [3988, 2988, 0], [3988, 12, 0], [12, 12, 0], [12, 1000, 0]])
  [[o, 0], [i, 12]].each { |l, x| 4.times { |k| p, q = l[k], l[(k + 1) % 4]; pt.face(k == 3 ? [[*p, 0], [x, 1900, 0], [x, 1900, 2100], [x, 1000, 2100], [x, 1000, 0], [*q, 0], [*q, 2700], [*p, 2700]] : [[*p, 0], [*q, 0], [*q, 2700], [*p, 2700]]) } }
  pt.face([[0, 1000, 0], [0, 1000, 2100], [12, 1000, 2100], [12, 1000, 0]])
  pt.face([[0, 1900, 0], [0, 1900, 2100], [12, 1900, 2100], [12, 1900, 0]])
  pt.face([[0, 1000, 2100], [0, 1900, 2100], [12, 1900, 2100], [12, 1000, 2100]])
  a = measure([pt], 0.25)['WL-64 T']
  check('... and so is a doorway: 0.90 x 2.10', [a['ow_n'], a['ow_a'].round(3)], [1, 1.89])

  # a wall in the form of a U whose middle leg is lower than the other two, and a room whose ring has a lower wall
  u = [[0, 0], [0, 3000], [3000, 3000], [3000, 0], [2900, 0], [2900, 2900], [100, 2900], [100, 0]]
  stepped = lambda do |name, sides, tops, low|
    pt = Part.new(name, "#{name} T")
    # (an edge ends where the lower leg does)
    at = lambda { |p, h| h > 1100 && [2900, 3000].include?(p[1]) ? [[*p, 1100]] : [] }
    sides.each { |a, b, h| pt.face([[*a, 0], [*b, 0], *at.call(b, h), [*b, h], [*a, h], *at.call(a, h)]) }
    tops.each { |poly, z| pt.face(poly.map { |x, y| [x, y, z] }) }
    low.each { |poly| pt.face(poly) }
    pt
  end
  hs = [2700, 1100, 2700, 2700, 2700, 1100, 2700, 2700]
  fresh
  a = measure([stepped.call('PA-65', u.each_index.map { |i| [u[i], u[(i + 1) % 8], hs[i]] },
                            [[u, 0], [[[0, 0], [100, 0], [100, 2900], [0, 3000]], 2700], [[[100, 2900], [2900, 2900], [3000, 3000], [0, 3000]], 1100], [[[2900, 0], [3000, 0], [3000, 3000], [2900, 2900]], 2700]],
                            [[[0, 3000, 1100], [100, 2900, 1100], [100, 2900, 2700], [0, 3000, 2700]], [[3000, 3000, 1100], [2900, 2900, 1100], [2900, 2900, 2700], [3000, 3000, 2700]]])], 0.25)['PA-65 T']
  check('a wall whose middle leg is lower than the others has no opening there', [a['ow_n'], a['wall'].round(3)], [0, ((3.0 + 3.0 + 2.9 + 2.9) / 2 * 2.7 + (3.0 + 2.8) / 2 * 1.1).round(3)])

  # ---- 1.10 rooms with one name
  bounds = Struct.new(:lo, :hi) do
    def empty?
      false
    end

    def corner(i)
      Geom::Point3d.new((i & 1).zero? ? lo[0] : hi[0], (i & 2).zero? ? lo[1] : hi[1], (i & 4).zero? ? lo[2] : hi[2])
    end
  end
  # id, the box in mm, the codes of the tagged things in it
  room = lambda do |id, x, y, z, w, d, h = 2700, codes = []|
    kids = codes.map { |c| g = Sketchup::Group.new(c, "#{c}-01 T"); g.definition = Sketchup::Definition.new(c, []); g }
    dfn = Struct.new(:bounds, :entities).new(bounds.new([x / 25.4, y / 25.4, z / 25.4], [(x + w) / 25.4, (y + d) / 25.4, (z + h) / 25.4]), kids)
    Struct.new(:definition, :entityID).new(dfn, id)
  end
  # the names the groups get in the table, and the names reported as shared
  named = lambda do |groups, others = [], inside = '', name = 'Bedroom'|
    c = ctx
    keys = groups.map { |g| E.mt_room_key(inside, name, g, Geom::Transformation.new, c) }
    keys.each_with_index { |k, i| c['rows'][["FN-0#{i} T", k]] = E.mt_new }
    others.each { |k| c['rows'][['FN-99 T', k]] = E.mt_new }
    same, split = E.mt_room_names(c)
    [keys.each_index.map { |i| c['rows'].keys.find { |t, _r| t == "FN-0#{i} T" }[1] }, same.map { |s| s['groups'] }, split.map { |s| s['rooms'].map { |r| r['id'] } }]
  end
  keys = [room.call(1, 0, 0, 0, 4000, 3000), room.call(2, 4100, 0, 0, 3000, 3000), room.call(3, 200, 200, 0, 3000, 2000), room.call(4, 0, 0, 3300, 4000, 3000), room.call(5, 0, 2990, 0, 4000, 10)]
  check('rooms of one name: next door and upstairs they are kept apart; furniture over the floor of a room, or one wall, belongs to it', named.call(keys), [['Bedroom', 'Bedroom (2)', 'Bedroom', 'Bedroom (3)', 'Bedroom'], [3], [[1, 2, 4]]])
  # floor, ceiling and furniture as groups of their own, on two storeys: they touch in height only
  parts = [room.call(1, 0, 0, -12, 4000, 3000, 12, ['FL']), room.call(2, 0, 0, 2700, 4000, 3000, 9, ['CL']), room.call(3, 500, 500, 0, 2000, 1800, 500, ['FN']),
           room.call(4, 0, 0, 2988, 4000, 3000, 12, ['FL']), room.call(5, 0, 0, 5700, 4000, 3000, 9, ['CL']), room.call(6, 500, 500, 3000, 2000, 1800, 2000, ['FN'])]
  check('rooms of one name: floor, ceiling and furniture in groups of their own are one room on each storey, in any order',
        [named.call(parts)[0], named.call(parts.reverse)[0].reverse], [['Bedroom'] * 3 + ['Bedroom (2)'] * 3, ['Bedroom (2)'] * 3 + ['Bedroom'] * 3])
  two = [room.call(1, 0, 0, -12, 4000, 3000, 3021, %w[FL CL]), room.call(2, 0, 0, 2988, 4000, 3000, 3021, %w[FL CL])]
  check('rooms of one name: two storeys whose ceiling and floor run into each other are two rooms; a number that a room of the model has is passed over',
        named.call(two, ['Bedroom (2)'])[0], ['Bedroom', 'Bedroom (3)'])
  wcs = [room.call(1, 0, 0, -12, 900, 1500, 12, ['FL']), room.call(2, 10_000, 0, -12, 900, 1500, 12, ['FL']), room.call(3, 10_000, 1490, 0, 900, 10)]
  check('rooms of one name: two toilets 900 wide are two rooms, a wall goes with the nearest', named.call(wcs)[0], ['Bedroom', 'Bedroom (2)', 'Bedroom (2)'])
  c = ctx
  lv = [0, 30_000].map { |x| E.mt_room_key('', 'Level 1', room.call(x, x, 0, 0, 9000, 9000), Geom::Transformation.new, c) }
  lv.each_with_index { |l, i| c['rows'][["FL-0#{i} T", E.mt_room_key(l, 'Bedroom', room.call(i + 1, i * 30_000, 0, 0, 4000, 3000), Geom::Transformation.new, c)]] = E.mt_new }
  _same, split = E.mt_room_names(c)
  check('rooms of one name: two blocks with a "Level 1" each', [c['rows'].keys.map { |k| k[1] }, split.map { |s| s['name'] }], [['Level 1 / Bedroom', 'Level 1 (2) / Bedroom'], ['Level 1']])

  # floor, furniture and lights as groups of their own on two storeys, no ceiling drawn
  parts = [room.call(1, 0, 0, -12, 4000, 3000, 12, ['FL']), room.call(2, 0, 0, 0, 3500, 2700, 2000, ['FN']), room.call(3, 1000, 1000, 2620, 2090, 1090, 80, ['LT']),
           room.call(4, 0, 0, 3288, 4000, 3000, 12, ['FL']), room.call(5, 0, 0, 3300, 3500, 2700, 2000, ['FN']), room.call(6, 1000, 1000, 5920, 2090, 1090, 80, ['LT'])]
  check('rooms of one name: lights belong to the floor below them, not to the storey above that is nearer',
        [named.call(parts)[0], named.call(parts.reverse)[0].reverse], [['Bedroom'] * 3 + ['Bedroom (2)'] * 3, ['Bedroom (2)'] * 3 + ['Bedroom'] * 3])
  parts = [room.call(1, 0, 0, -12, 4000, 3000, 92, ['FL']), room.call(2, 1500, 900, 0, 2000, 1800, 500, ['FN']), room.call(3, 1000, 1000, 2620, 2090, 1090, 80, ['LT'])]
  check('rooms of one name: a floor, a low bed and the lights are one room', named.call(parts)[0], ['Bedroom'] * 3)
  c = ctx
  chairs = (0...3).map { |i| E.mt_room_key('', 'Chair', room.call(i, i * 900, 8000, 0, 550, 550, 800), Geom::Transformation.new, c) }
  chairs.each_with_index { |k, i| c['untagged'][i] = { 'room' => k } }
  bed, study = [room.call(8, 0, 0, 0, 4000, 3000), room.call(9, 500, 500, 0, 2500, 2000)].map { |g| E.mt_room_key('', 'Bedroom', g, Geom::Transformation.new, c) }
  c['rows'][['FL-01 T', bed]] = E.mt_new
  c['untagged'][9] = { 'room' => study }
  c['room_recs'][bed] = { 'floor' => 12 }
  same, split = E.mt_room_names(c)
  check('things without a tag are no rooms: not numbered, not reported as shared, and the record of the room round them stays',
        [c['untagged'].values.map { |u| u['room'] }, same, split, c['room_recs']], [%w[Chair Chair Chair Bedroom], [], [], { 'Bedroom' => { 'floor' => 12 } }])

  # ---- 1.10 export_web_walk
  doors = ['A-Cua', "C\u1EEDa ch\u00EDnh 1.4m", 'Door 900', 'cua_WC', 'Doors']
  others = ['Cua so 1200', "C\u1EEDa s\u1ED5 P1", 'Window door', 'Indoor plant', 'Outdoor', 'Tủ']
  check('web walk: doors by name (English, Vietnamese with or without accents); windows and "indoor" are not', [doors.map { |n| E.ww_door_name?(n) }, others.map { |n| E.ww_door_name?(n) }], [[true] * 5, [false] * 6])

  puts "\n#{@pass} PASS, #{@fail.size} FAIL"
  RESULT = { 'pass' => @pass, 'fail' => @fail }.freeze
end
exit(1) if !SuMcpOffline::RESULT['fail'].empty? && !defined?(::Sketchup)
